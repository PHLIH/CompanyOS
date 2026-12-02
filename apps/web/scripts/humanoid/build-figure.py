"""Build public/humanoid/figure.glb from the "Ball Joint Doll Basemesh" Sketchfab download.

Source: "Ball Joint Doll Basemesh" by ChamberSu1996, CC-BY-4.0
https://sketchfab.com/3d-models/ball-joint-doll-basemesh-df21b9e5b2f34283aafb8bacee141496
(credit shown on /humanoid and in public/humanoid/NOTICE.txt).

The download holds three dolls: standing (`.001`, waist `.002`), posed, and exploded. This keeps the
standing one from mid-thigh up, drops the inverted-hull outline meshes (the page draws its own outline
from the same geometry) and the UVs, turns it to face +z, and groups the rigid parts by how they move:

  head   turns at the neck: its origin is the base of the egg
  upper  chest, shoulders, arms and hands: sways from the waist joint, breathes
  lower  waist, hips, thighs: stands still

Every vertex carries its body part's id in the red channel of COLOR_0 (id * 16), so the page can
dress each part: the doll's joints are where a garment ends.

    unzip ball_joint_doll_basemesh.zip -d doll
    .venv/bin/python -I build-figure.py doll/scene.gltf figure.raw.glb
    npx @gltf-transform/cli meshopt figure.raw.glb apps/web/public/humanoid/figure.glb
"""
import sys
import numpy as np
import trimesh

source, out = sys.argv[1:3]
GROUPS = {
    "head": ["head.001"],
    "upper": ["chest.001", "clavicleKnot.001", "shoulder.001", "upperArm.001", "elbow.001", "foreArm.001",
              "forearmKnot.001", "palm.001"]
             + [f"{f}{p}.001" for f in ("thumb", "index", "middle", "ring", "pinky") for p in ("Root", "Mid", "Tip")]
             + ["inderMid.001", "thunbKnot.001"] + [f"{f}Knot.001" for f in ("index", "middle", "ring", "pinky")],
    "lower": ["waist.002", "hip.001", "tight.001"],
}
GROUPS["upper"] = [p for p in dict.fromkeys(GROUPS["upper"]) if p != "indexMid.001"]

scene = trimesh.load(source, force="scene")
graph = scene.graph
by_part = {}
for node in graph.nodes_geometry:
    if not node.endswith("_check_0"):
        continue
    transform, name = graph[node]
    mesh = scene.geometry[name].copy()
    mesh.apply_transform(transform)
    by_part[node[: -len("_check_0")]] = mesh

# The standing doll stands at z = -2 facing -z: bring it to the origin, facing the camera.
turn = trimesh.transformations.rotation_matrix(np.pi, [0, 1, 0])
place = trimesh.transformations.translation_matrix([0, 0, 2.0])
to_page = turn @ place

# Body part ids, shared with the page (src/app/[locale]/humanoid/outfits.ts, `Zone`).
ZONES = {"chest": 1, "clavicleKnot": 2, "shoulder": 3, "upperArm": 4, "elbow": 5, "foreArm": 6,
         "forearmKnot": 7, "waist": 9, "hip": 10, "tight": 11, "head": 12}
HAND = 8

def zone_of(part):
    return ZONES.get(part.split(".")[0], HAND)

meshes = {}
for group, parts in GROUPS.items():
    missing = [p for p in parts if p not in by_part]
    if missing:
        raise SystemExit(f"missing parts in {group}: {missing}")
    pieces = []
    for part in parts:
        piece = by_part[part].copy()
        # Welded per part, never across parts: the quad grid is recovered from shared edges, and a
        # vertex shared by two parts would carry only one of their ids.
        piece.merge_vertices()
        colors = np.zeros((len(piece.vertices), 4), dtype=np.uint8)
        colors[:, 0] = zone_of(part) * 16
        colors[:, 3] = 255
        piece.visual = trimesh.visual.ColorVisuals(piece, vertex_colors=colors)
        pieces.append(piece)
    mesh = trimesh.util.concatenate(pieces)
    mesh.apply_transform(to_page)
    meshes[group] = mesh

head_lo, head_hi = meshes["head"].bounds
pivots = {
    "head": np.array([(head_lo[0] + head_hi[0]) / 2, head_lo[1] + 0.012, (head_lo[2] + head_hi[2]) / 2]),
    "upper": np.array([0.0, meshes["lower"].bounds[1][1] - 0.03, 0.0]),
    "lower": np.zeros(3),
}

out_scene = trimesh.Scene()
for group, mesh in meshes.items():
    mesh.apply_translation(-pivots[group])
    out_scene.add_geometry(mesh, node_name=group, geom_name=group,
                           transform=trimesh.transformations.translation_matrix(pivots[group]))
out_scene.export(out, include_normals=True)
chest = by_part["chest.001"].copy()
chest.apply_transform(to_page)
print("chest top", round(float(chest.bounds[1][1]), 3), "| clavicle top", round(float(trimesh.util.concatenate([by_part["clavicleKnot.001"]]).bounds[1][1]), 3))
for group, mesh in meshes.items():
    print(f"{group:6} tris {len(mesh.faces):7d}  pivot {np.round(pivots[group], 3).tolist()}  size {np.round(mesh.extents, 3).tolist()}")
