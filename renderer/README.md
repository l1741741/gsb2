# Canvas Scene Renderer

A dependency-free JavaScript sample for drawing a small 2D scene graph with the browser's Canvas 2D API, plus an offline voxel-shell preview and OBJ exporter. It is intentionally a compact starting codebase, not a full game engine.

## Requirements

- Node.js 20 or newer for tests and the exporter.
- A modern browser for the visual demos.
- No third-party packages or remote assets.

## Verify

From this directory:

```sh
npm test
npm run demo
```

Open `http://localhost:4173/demo/` for the original 2D canvas scene, and `http://localhost:4173/demo/voxel.html` for the voxel shell preview. The server runs from the renderer directory so it can serve both `demo/` and `src/` modules.

Export a mesh from the command line:

```sh
npm run export -- demo/samples/two-tone-hole.txt --out /tmp/two-tone
npm run export -- demo/samples/sealed-cavity.txt --no-cavities
```

## Canvas scene API

`src/scene.js` exports `group`, `rectangle`, `circle`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Voxel shell pipeline

`src/voxel/` turns integer-coordinate voxels into a low-poly exterior shell.

- `parse.js` reads `x, y, z, material` records. Coordinates are integers, may be negative, and the three axis lengths do not have to match. `CHUNK x, y, z` … `ENDCHUNK` adds a chunk origin to local coordinates; chunks may appear in any order and may overlap. `#` starts a comment. Empty space is implicit; only solid records are read.
- `grid.js` resolves records per coordinate. The same coordinate with the same material is a **duplicate**; with a different material it is a **conflict**. A conflict is resolved by the lexicographically smallest material id, so the verdict and the geometry never depend on input order. Bounds, material list and diagnostics are exposed.
- `mesh.js` emits a face only at a solid/empty seam (six-neighbour test), then greedily merges coplanar faces that share orientation and material. A merged rectangle is built only from cells present in its plane, so merging never crosses a material boundary or spans a hole. `buildMesh(grid, { keepCavityWalls: false })` drops the inward walls of voids that are enclosed except for corner-only contact. Voids connected to the exterior through 6-neighbour empty cells (open grooves and through-holes) are always kept.
- `obj.js` exports OBJ + MTL and imports them independently. Per-material area, face count and bounding box come from the geometry, not from cached state.
- `camera.js` and `render.js` provide the orbit camera, back-face test, painter's-order projection, screen picking, and Canvas drawing for the browser preview.

Determinism: quad and group order is canonical (plane axis, plane, normal, material, then u/v), so identical input with reordered or regrouped chunks produces byte-identical OBJ and identical statistics.

## Samples

`demo/samples/` contains the acceptance scenes:

| File | What it exercises |
| --- | --- |
| `two-tone-hole.txt` | A two-material wall with a 2×2 through-hole at the material seam. Oblique faces never merge across the seam or the hole. |
| `sealed-cavity.txt` | A 3×3×3 block with the centre voxel removed: one fully enclosed void. |
| `chunked-wall.txt` | A straight 10×1×1 wall split across three chunks. |
| `corner-gap.txt` | A hollow 3×3×3 block with a corner voxel also removed: the interior void touches the exterior only at a corner, i.e. diagonally. |
| `duplicates.txt` | One duplicate and one conflicting record. |

Measured statistics (voxel unit = 1):

| Sample | Raw faces | Merged faces | Area (cavity walls kept) | Area (cavity walls off) |
| --- | --- | --- | --- | --- |
| `two-tone-hole` | 124 | 24 | 124 (red 62 / blue 62) | 124 |
| `sealed-cavity` | 60 | 12 | 60 | 54 |
| `chunked-wall` | 42 | 6 | 42 | 42 |
| `corner-gap` | 60 | 18 | 60 | 54 |
| `duplicates` | 16 | 10 | 16 (red 8 / blue 8) | 16 |

Interpretation:

- Merging changes face count only; total area is invariant (124 = 124, 60 = 60, 42 = 42). The two-material wall goes from 124 small faces to 24 merged faces without losing area.
- The sealed cavity loses exactly 6 units of area when its inner walls are dropped (60 → 54). The `corner-gap` sample shows the same 6-unit drop: the diagonal-only contact does not connect the void to the exterior.
- The chunked wall merges into a single 10×1 strip on each side: the same six quads as an unchunked wall, with a 10×1 top face spanning the chunk seams.

## Browser preview

`demo/voxel.html` shows the same geometry with a Canvas 2D orbit camera:

- Toggle between the raw (unmerged) faces and the merged mesh.
- Toggle back-face culling and orbit all the way around; the visible set always matches the faces whose outward normal points at the camera.
- Toggle cavity walls on/off and compare the area readout.
- Filter by material; the statistics table lists area, face count and bounding box per material.
- Click a face to highlight the voxels behind it (a merged quad lists every source voxel).
- Download OBJ and MTL, then load them back through the independent importer. The panel compares imported per-material area/face count/bounds against the live preview.

Note: the preview draws with the painter's algorithm (no z-buffer), so two intersecting faces at nearly the same depth can paint in screen-space order. The back-face test itself is exact.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract and exercise the voxel pipeline: parsing, duplicate/conflict resolution, face extraction, merge invariants, winding, cavity handling, chunk-order determinism, OBJ round-trip, and a 16-step orbit of the back-face test. They do not substitute for browser rendering; use the demos to inspect the actual output.
