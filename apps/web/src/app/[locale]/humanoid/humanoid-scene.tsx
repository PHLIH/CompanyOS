'use client';

import { Canvas, useFrame, useLoader, useThree } from '@react-three/fiber';
import { type RefObject, Suspense, useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

import { supportsWebGL2 } from '@kortix/ui/shader-safe';

import type { CallSignals } from './call';
import { EXPRESSION_WORDS, type ExpressionName as Expression } from './expressions';
import type { Job } from './outfits';
import { Lips } from './lipsync';
import { Rig } from './rig';

/**
 * What the frame must hold, in metres: from the waist to just above the head, like a person on a call.
 * `top` stays fixed, so a tall phone screen shows more of the body below instead of empty space above.
 */
const SUBJECT = { top: 1.665, height: 0.72, width: 0.5 };
const FOV = 24;

/** One softbox: a large, evenly lit rectangle aimed at the figure. `power` above 1 is the point: it is a light. */
function softbox(width: number, height: number, power: number, x: number, y: number, z: number): THREE.Mesh {
  const box = new THREE.Mesh(
    new THREE.PlaneGeometry(width, height),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(power, power, power), side: THREE.DoubleSide }),
  );
  box.position.set(x, y, z);
  box.lookAt(0, 1.2, 0);
  return box;
}

/**
 * A photo studio, built instead of downloaded: large soft lights are what model clay, and the glass
 * of the face reflects them as long clean highlights.
 */
function Studio() {
  const gl = useThree((state) => state.gl);
  const environment = useMemo(() => {
    const studio = new THREE.Scene();
    studio.background = new THREE.Color(0.09, 0.09, 0.1);
    studio.add(
      softbox(3.6, 2.6, 2.4, -2.8, 3, 2.6), // key, high on the left
      softbox(0.8, 4, 3.2, 3, 1.6, -1.8), // strip from behind on the right: the edge light
      softbox(5, 5, 0.6, 0, 6, 0.4), // overhead
      softbox(2.6, 2.6, 0.9, 3.2, 1.2, 2.6), // fill from the right
    );
    const pmrem = new THREE.PMREMGenerator(gl);
    const texture = pmrem.fromScene(studio, 0.03).texture;
    pmrem.dispose();
    studio.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (mesh.isMesh) {
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
      }
    });
    return texture;
  }, [gl]);
  useEffect(() => () => environment.dispose(), [environment]);
  return <primitive object={environment} attach="environment" />;
}

/**
 * Keeps the frame rate up on weak GPUs: the render resolution steps down by 0.25 while frames average slower than
 * SLOW_MS, and back up after FAST_SECONDS of frames faster than FAST_MS, waiting COOLDOWN between steps so it
 * never oscillates. A full-screen retina canvas at DPR 2 shades about 5 million pixels a frame.
 */
const DPR_MIN = 1;
const DPR_STEP = 0.25;
const SLOW_MS = 24;
const FAST_MS = 14;
const FAST_SECONDS = 4;
const COOLDOWN = 3;
function AdaptiveResolution() {
  const setDpr = useThree((state) => state.setDpr);
  const statsRef = useRef({ dpr: 0, max: 0, sum: 0, frames: 0, seen: 0, hiddenAt: 0, windowStart: 0, fastSince: -1, changedAt: 0 });
  useFrame((state, delta) => {
    const stats = statsRef.current;
    const time = state.clock.elapsedTime;
    if (!stats.max) {
      stats.max = Math.min(2, window.devicePixelRatio || 1);
      stats.dpr = stats.max;
      stats.windowStart = time;
    }
    // The first frames compile shaders, and a background tab returns with one long gap: neither is a slow device.
    // How long a frame took cannot tell them apart from a slow GPU (which can take seconds a frame), so ask the page.
    if (document.hidden) stats.hiddenAt = performance.now();
    if (++stats.seen <= 3 || document.hidden || performance.now() - stats.hiddenAt < 500) return;
    stats.sum += delta * 1000;
    stats.frames++;
    if (time - stats.windowStart < 1) return;
    const average = stats.sum / stats.frames;
    stats.sum = 0;
    stats.frames = 0;
    stats.windowStart = time;
    if (time - stats.changedAt < COOLDOWN) return;
    if (average > SLOW_MS && stats.dpr > DPR_MIN) {
      stats.dpr = Math.max(DPR_MIN, stats.dpr - DPR_STEP);
      stats.changedAt = time;
      stats.fastSince = -1;
      setDpr(stats.dpr);
    } else if (average < FAST_MS && stats.dpr < stats.max) {
      if (stats.fastSince < 0) stats.fastSince = time;
      if (time - stats.fastSince >= FAST_SECONDS) {
        stats.dpr = Math.min(stats.max, stats.dpr + DPR_STEP);
        stats.changedAt = time;
        stats.fastSince = -1;
        setDpr(stats.dpr);
      }
    } else {
      stats.fastSince = -1;
    }
    state.gl.domElement.dataset.dpr = String(stats.dpr);
  });
  return null;
}

/** Keeps the figure framed on any viewport: a narrow phone backs the camera off instead of cropping the shoulders. */
function Framing() {
  const camera = useThree((state) => state.camera);
  const aspect = useThree((state) => state.size.width / state.size.height);
  useEffect(() => {
    const half = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
    const distance = Math.max(SUBJECT.height / 2 / half, SUBJECT.width / 2 / (half * aspect));
    const centerY = SUBJECT.top - distance * half;
    camera.position.set(0, centerY + 0.04, distance);
    camera.lookAt(0, centerY, 0);
  }, [camera, aspect]);
  return null;
}

/** Above this microphone level (RMS) the caller is talking; it counts for half a second after, across breaths. */
const HEARING_RMS = 0.016;
const HEARING_HOLD = 0.5;
/** The frame her wake-up starts on: the first frames stall on shader compiles and would eat its timing. */
const WAKE_FRAME = 3;
/** With nobody there (no pointer, key or call) for this many seconds, she dozes off; anything wakes her. */
const DOZE_AFTER = 75;

function Robot({ expression, job, speakingRef, signals, onCall, onReady }: HumanoidSceneProps) {
  const gltf = useLoader(GLTFLoader, '/humanoid/figure.glb', (loader) => loader.setMeshoptDecoder(MeshoptDecoder));
  const still = useMemo(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches, []);
  const rig = useMemo(() => {
    const made = new Rig(gltf.scene);
    // She appears asleep; her wake-up starts a few frames in (see WAKE_FRAME), after the first frames' shader compile.
    if (!still) made.face.flash('sleepy', Infinity);
    return made;
  }, [gltf, still]);

  const clock = useThree((state) => state.clock);
  useEffect(() => onReady?.(), [onReady]);
  // Leaving the page frees the figure's GPU buffers, textures and programs.
  useEffect(() => () => rig.dispose(), [rig]);
  const framesRef = useRef(0);
  const awakeAtRef = useRef(0);
  const dozingRef = useRef(false);
  const pointerRef = useRef({ x: 0, y: 0 });
  useEffect(() => {
    rig.face.set(expression);
    awakeAtRef.current = clock.elapsedTime;
  }, [rig, expression, clock]);
  useEffect(() => rig.wear(job, clock.elapsedTime), [rig, job, clock]);
  const { levelRef, micLevelRef, spectrumRef, speechEndRef, speakingRef: callSpeakingRef, reactRef, mood } = signals;
  const lips = useMemo(() => new Lips(), []);
  useEffect(() => {
    reactRef.current = (name, seconds) => rig.face.react(name, seconds);
    return () => void (reactRef.current = null);
  }, [rig, reactRef]);
  const heardAtRef = useRef(-Infinity);

  useFrame((state, delta) => {
    const time = state.clock.elapsedTime;
    const voice = callSpeakingRef.current;
    // Held Space fakes speech only off a call: on one, her mouth is her real voice.
    const speaking = voice || (!onCall && speakingRef.current);
    // On a call the mouth follows her real voice (speech sits around 0.05–0.25 RMS); held Space fakes syllables.
    const level = voice
      ? Math.min(1, levelRef.current * 5)
      : speaking
        ? Math.max(0, Math.sin(time * 3.1) + 0.6) * 0.5 * (0.35 + 0.65 * Math.abs(Math.sin(time * 13.7)))
        : 0;
    const heard = onCall ? micLevelRef.current : null;
    // Her mouth shape from the sound of her voice; without a call's spectrum the level picks it.
    const spectrum = voice ? spectrumRef.current?.() : null;
    const viseme = spectrum ? lips.update(spectrum.db, spectrum.binHz, time, delta) : null;
    if (!voice) lips.reset();
    // Eyes shut a moment longer, then open with a quick wide-eyed flash: she wakes as you arrive.
    if (++framesRef.current === WAKE_FRAME && !still)
      rig.face.sequence([
        { expression: 'sleepy', seconds: 0.5 },
        { expression: 'surprised', seconds: 0.22 },
      ]);
    const { pointer } = state;
    const moved = Math.abs(pointer.x - pointerRef.current.x) + Math.abs(pointer.y - pointerRef.current.y) > 0.002;
    if (moved) pointerRef.current = { x: pointer.x, y: pointer.y };
    if (moved || onCall || speaking) {
      awakeAtRef.current = time;
      if (dozingRef.current) rig.face.react('surprised', 0.35);
      dozingRef.current = false;
    } else if (!still && time - awakeAtRef.current > DOZE_AFTER) {
      dozingRef.current = true;
    }
    if (onCall) {
      const now = performance.now() / 1000;
      if (micLevelRef.current > HEARING_RMS) heardAtRef.current = now;
      rig.face.feel(mood.feel(now, voice, now - heardAtRef.current < HEARING_HOLD));
    } else {
      rig.face.feel(dozingRef.current ? 'sleepy' : null);
    }
    // A background tab returns with one huge delta: clamp it so nothing snaps.
    // How much of her answer is left to play: the speech arrives seconds ahead of the sound.
    const voiceRemaining = voice ? Math.max(0, speechEndRef.current - performance.now() / 1000) : null;
    rig.update(time, Math.min(delta, 0.05), state.pointer.x, state.pointer.y, Math.min(level, 1), speaking, still, heard, onCall, viseme, voiceRemaining);
    // The face and mouth on show, on the canvas as `data-face` and `data-mouth`: tests read them without pixels.
    const canvas = state.gl.domElement;
    const { dataset } = canvas;
    const showing = rig.face.showing ?? '';
    if (dataset.face !== showing) {
      dataset.face = showing;
      // Her expression for screen readers too: the canvas is an image named by what her face shows.
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', showing ? `Kortix humanoid, ${EXPRESSION_WORDS[showing]}` : 'Kortix humanoid');
    }
    const mouth = viseme ?? '';
    if (dataset.mouth !== mouth) dataset.mouth = mouth;
  });

  return <primitive object={rig.root} />;
}

export interface HumanoidSceneProps {
  expression: Expression;
  /** The job she is dressed for; changing it knits the new outfit in. */
  job: Job;
  /** True while Space is held: she speaks without a call. A ref, so it drives her every frame without rendering React. */
  speakingRef: RefObject<boolean>;
  /** The live call's voices and her feelings. */
  signals: CallSignals;
  /** A call is on: her feelings and the caller's voice drive the face. */
  onCall: boolean;
  /** Called once the figure is loaded and in the scene. */
  onReady?: () => void;
}

export default function HumanoidScene(props: HumanoidSceneProps) {
  // three renders through WebGL2 only, and without it R3F's <Canvas> throws past every error boundary.
  if (!supportsWebGL2()) return <div className="h-full w-full" aria-hidden />;

  return (
    <Canvas dpr={[1, 2]} camera={{ fov: FOV, near: 0.1, far: 20 }} gl={{ antialias: true, alpha: true }}>
      <Studio />
      <Framing />
      <AdaptiveResolution />
      {/* The studio does the modelling; one key gives the clay a direction, so the form reads at a glance. */}
      <directionalLight position={[-2, 3, 2.4]} intensity={1.2} />
      <Suspense fallback={null}>
        <Robot {...props} />
      </Suspense>
    </Canvas>
  );
}
