// `kortix artifacts` publish, add, versions and restore: upload files and save
// or restore versions.
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import {
  createArtifact,
  listArtifactVersions,
  restoreArtifactVersion,
  saveArtifact,
  shareArtifactPath,
  type Artifact,
  type ArtifactFileInput,
} from '@kortix/sdk';
import { formatRelative } from '@kortix/shared';
import { fail, missing } from '../command-helpers.ts';
import { C, pad, status } from '../style.ts';
import type { ArtifactsRun } from './artifacts-run.ts';

/** Documents a file artifact opens, in the order the API picks a folder's entry: a deck before its PDF copy. */
const DOCUMENTS = ['pptx', 'ppt', 'xlsx', 'xls', 'csv', 'tsv', 'docx', 'pdf'];
const documentRank = (path: string) => {
  const ext = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
  const rank = path.includes('/') ? -1 : DOCUMENTS.indexOf(ext);
  return rank === -1 ? DOCUMENTS.length : rank;
};

/** The name one file publishes under: `index.md` for Markdown, `index.html` for HTML, its own name for a document. */
function singleFileName(path: string): string {
  if (/\.(md|markdown)$/i.test(path)) return 'index.md';
  if (/\.html?$/i.test(path)) return 'index.html';
  return basename(path);
}

/** The files to publish: a folder's tree, or one file (see `singleFileName`). */
async function collectFiles(path: string): Promise<Record<string, ArtifactFileInput>> {
  const info = await stat(path);
  if (!info.isDirectory()) return { [singleFileName(path)]: await fileInput(path) };
  const out: Record<string, ArtifactFileInput> = {};
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out[relative(path, full).split(sep).join('/')] = await fileInput(full);
    }
  };
  await walk(path);
  return out;
}

/** Raw bytes per request: well inside the API's 32 MB and its 25 s request deadline on a slow uplink. */
const BATCH_BYTES = 12 * 1024 * 1024;
const sizeOf = (file: ArtifactFileInput) => (file.content !== undefined ? Buffer.byteLength(file.content) : Math.floor((file.content_base64?.length ?? 0) * 0.75));

/** Split the files into requests of at most BATCH_BYTES, the entry (`entry`, index.*, else the top document) in the first. */
function batches(files: Record<string, ArtifactFileInput>, entry?: string): Array<Record<string, ArtifactFileInput>> {
  const rank = (path: string) => (path === entry ? -2 : /^index\.(md|html?)$/.test(path) ? -1 : documentRank(path));
  const paths = Object.keys(files).sort((x, y) => rank(x) - rank(y));
  const out: Array<Record<string, ArtifactFileInput>> = [];
  let current: Record<string, ArtifactFileInput> = {};
  let size = 0;
  for (const path of paths) {
    const bytes = sizeOf(files[path]!);
    if (size > 0 && size + bytes > BATCH_BYTES) {
      out.push(current);
      current = {};
      size = 0;
    }
    current[path] = files[path]!;
    size += bytes;
  }
  out.push(current);
  return out;
}

// A CSV goes as bytes: it may not be UTF-8.
const TEXT = /\.(html?|css|m?js|json|txt|md|markdown|svg|xml)$/i;
async function fileInput(path: string): Promise<ArtifactFileInput> {
  const bytes = await readFile(path);
  return TEXT.test(path) ? { content: bytes.toString('utf8') } : { content_base64: bytes.toString('base64') };
}


export async function artifactsPublish(sub: string, { pid, f, a0, a1, meta, resolve, out, shared }: ArtifactsRun): Promise<number> {
  switch (sub) {
    case 'publish': {
      if (!a0) return missing('a file or a folder');
      let files: Record<string, ArtifactFileInput>;
      try {
        files = await collectFiles(a0);
      } catch {
        return fail(`Cannot read ${a0}.`);
      }
      // A title is a name: an explanation after ':' / ' - ' / '—' / '→' belongs in --description.
      if (f.title && /:|\s[-–—]\s|→/.test(f.title)) {
        process.stderr.write(`${C.dim}hint: a title is a short name ("${f.title.split(/:|\s[-–—]\s|→/)[0]!.trim()}"); put the rest in --description${C.reset}\n`);
      }
      const entry = f.entry?.replace(/^\.?\/+/, '');
      if (entry !== undefined && !files[entry]) return fail(`--entry ${entry} is not in ${a0}.`);
      const [first, ...rest] = batches(files, entry);
      let a: Artifact;
      if (f.id) {
        const id = await resolve(f.id);
        if (!id) return 1;
        a = await saveArtifact(pid, id, {
          files: first,
          ...(f.title ? { title: f.title } : {}),
          ...(f.description ? { description: f.description } : {}),
          ...(meta.kind ? { kind: meta.kind } : {}),
          ...(f.baseVersion ? { base_version: f.baseVersion } : {}),
        });
      } else {
        a = await createArtifact(pid, { files: first, ...meta, ...(entry ? { entry } : {}) });
      }
      // The entry went first; the rest of a large folder follows as plain saves.
      for (const [i, batch] of rest.entries()) {
        if (!f.json) process.stderr.write(`${C.dim}uploading ${i + 2} of ${rest.length + 1}${C.reset}\n`);
        a = await saveArtifact(pid, a.artifact_id, { files: batch });
      }
      return shared(a, f.id ? 'Saved' : 'Published');
    }
    case 'add': {
      if (!a0) return missing('a path in Files');
      return shared(await shareArtifactPath(pid, { path: a0.startsWith('/') ? a0 : `/${a0}`, ...meta }), 'Shared');
    }
    case 'versions': {
      const id = await resolve(a0);
      if (!id) return a0 ? 1 : missing('an artifact id');
      const versions = await listArtifactVersions(pid, id);
      if (f.json) return out(versions, '');
      if (!versions.length) return out(null, 'No saves in the recent Files history.');
      for (const v of versions) process.stdout.write(`${pad(`#${v.number}`, 6)}${pad(formatRelative(v.created_at, { maxRelativeDays: null }) ?? '—', 9)}${C.dim}${v.id}${C.reset}\n`);
      return 0;
    }
    default: {
      const id = await resolve(a0);
      if (!id) return a0 ? 1 : missing('an artifact id');
      if (!a1) return missing('the version id to restore (from `kortix artifacts versions`)');
      const a = await restoreArtifactVersion(pid, id, a1);
      return out(a, status.ok(`Restored "${a.title}" to that version, as a new save`));
    }
  }
}
