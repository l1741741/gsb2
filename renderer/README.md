# Canvas Scene Renderer

A dependency-free JavaScript sample for drawing a small 2D scene graph with the browser's Canvas 2D API. It is intentionally a compact starting codebase, not a full game engine.

## Requirements

- Node.js 20 or newer for tests.
- A modern browser for the visual demo.
- No third-party packages or remote assets.

## Verify

From this directory:

```sh
npm test
npm run demo
```

Open `http://localhost:4173/demo/` to inspect the static scene. The server runs from the renderer directory so it can serve both `demo/` and `src/` modules. The demo uses only local JavaScript and Canvas primitives.

## Current API

`src/scene.js` exports `group`, `rectangle`, `circle`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract. They do not substitute for browser rendering; use the demo to inspect the actual output.

## Water-flow WebGL proof scene

`demo-water/` is a top-down WebGL proof scene for checking flow-map water shading against a given velocity grid. Open `http://localhost:4173/demo-water/` (any free port works, e.g. `python3 -m http.server 4761`).

- `water/flowfield.js` — grid types, bilinear sampling (no whole-cell breaks between neighbouring flow directions), texture encoders, import parsing, and the three deterministic sample generators: a bend with a recirculation eddy, a still pond, and a lake whose inner island keeps exactly one cell of water on its top and left edges.
- `water/simclock.js` — fixed-step deterministic clock. The advection phase is integrated analytically from the period-change timeline, so the same time always gives the same frame, jumping and sequential play agree exactly, and editing the loop period never shifts the current phase (no whole-frame jump).
- `water/noise.js` — seeded, seamlessly tiling value noise.
- `water/webgl-renderer.js` + `water/shaders.js` — two-phase flow-map advection (still water never drifts), depth-attenuated ripple amplitude near shores, a toggleable shoreline foam band, and a single water mask that covers both inner islands and the outer rim, so dry pixels never show flow texture.

The page supports pause, single-step (1/60 s), and time jumps; a click reads back the mask/depth/flow values of the selected cell; arrows overlay the flow grid. "导出当前帧" saves one PNG of the fixed camera view and "保存参数 JSON" saves the clock state (including the period timeline), every render parameter, and the source grid dimensions.

Imported grids are JSON: `{"width": W, "height": H, "data": [...]}` with row-major data, row 0 at the top. Mask and depth take `W*H` numbers; the flow grid takes `2*W*H` numbers or `W*H` `[vx, vy]` pairs. The three grids may have different dimensions.

`npm test` covers the shading-relevant guarantees: sampling continuity, zero flow in the pond, the recirculation zone, the island's one-cell water edges, dry cells carrying no flow, clock determinism across jumps and period edits, and noise tileability.
