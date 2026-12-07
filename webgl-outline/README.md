# WebGL Outline Proof Page

A dependency-free WebGL2 proofing page for checking the on-screen outline of
selected opaque single-color triangle meshes, including how hidden edges
should be hinted when a part is partially or fully occluded.

It is a local proofing tool, not a production engine: no third-party packages,
no remote assets, no build step.

## Requirements

- A browser with WebGL2 (any current Chrome / Edge / Firefox / Safari).
- Node.js 20 or newer only for the headless unit tests.
- Python 3 for the optional static file server.

## Run

From this directory:

```sh
npm run demo          # serves on http://localhost:4174/demo/
npm test              # node --test, no browser needed
```

If port 4174 is already taken, serve on another port:

```sh
python3 -m http.server 47831
# then open http://localhost:47831/demo/
```

## What the page demonstrates

1. **Picking.** Click a part to select it; Shift+click adds or removes parts.
   Picking is a CPU ray/triangle test keyed by object id, so two nearby parts
   with identical fill colors are still independently selectable. The panel
   shows the selected ids.
2. **Visible outline.** Only feature edges are drawn — boundary edges and
   creases above a 35-degree dihedral threshold. Coplanar triangulation edges
   (cylinder cap fans, ear-clipping diagonals, quad splits) never appear. Each
   edge is expanded into a screen-space quad in the vertex shader, so the
   width is specified in interface pixels and stays constant through dolly,
   window resize, and device-pixel-ratio changes. Color and width are
   adjustable in the side panel.
3. **Occlusion hint.** The opaque scene renders into a multisampled
   framebuffer; its depth is resolved to a texture. Every edge fragment
   compares its own depth with that texture.
   - Hint on: an edge behind another surface is drawn in a second, dashed
     style; foreground edges keep the normal style.
   - Hint off: occluded fragments are discarded, so a fully hidden selected
     part leaves no line at all.
4. **Touching selected parts.** Each selected part can take its own tint
   ("相邻件自动异色"), so two same-colored parts in face contact keep readable
   individual extents. Their shared seam is drawn deterministically in scene
   order rather than z-fighting.
5. **Three built-in geometries.** Scenario buttons switch between partial
   occlusion, full occlusion, and adjacent contact. "保存对照图片对" writes two
   PNGs from the identical camera, selection, colors and line width —
   `*-hint-on.png` and `*-hint-off.png` — for pixel-by-pixel comparison.

## Architecture

| File | Responsibility |
| --- | --- |
| `src/math.js` | Column-major mat4 / vec3 helpers. |
| `src/color.js` | Color parsing and the per-part tint palette. |
| `src/polygon.js` | Ear-clipping polygon triangulation. |
| `src/geometry.js` | Box / cylinder / extruded-L meshes and feature-edge extraction. |
| `src/camera.js` | Yaw/pitch/dolly orbit camera and pick-ray construction. |
| `src/picking.js` | Möller–Trumbore ray/triangle mesh intersection. |
| `src/scenario.js` | The three built-in proofing scenarios. |
| `src/shaders.js` | GLSL ES 3.00 scene and edge programs. |
| `src/renderer.js` | WebGL2 framebuffers, buffers, and the render loop. |
| `src/app.js` | DOM controls, pointer input, selection, screenshots. |

### Frame structure

1. Opaque single-color meshes render into a 4x multisampled FBO holding an
   RGBA color renderbuffer and a DEPTH_COMPONENT24 depth renderbuffer.
2. The multisampled depth is blitted into a sampled `DEPTH_COMPONENT24`
   texture; the color is blitted to the default framebuffer for display.
3. Selected parts' feature-edge quads draw to the default framebuffer with
   depth testing disabled. Occlusion is decided per fragment against the
   resolved depth texture inside the edge fragment shader.

## Tests

`node --test` covers the parts that do not need a GPU: matrix math, polygon
triangulation, feature-edge classification (including coplanar-diagonal
removal), color parsing, camera rays, ray picking, and a stub-WebGL2 check of
the renderer's call contract and DPR line-width conversion. Browser rendering
itself must be verified by opening the demo; the stub does not rasterize.
