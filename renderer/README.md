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

## Hidden-line wireframe tool

This repository also contains a second, independent tool: turn a triangle mesh
into an editable hidden-line vector drawing (solid = visible edge, dashed =
edge hidden behind the outer shell). It shares no code with the 2D scene
renderer above.

```sh
npm run demo     # then open http://localhost:4173/demo/wireframe.html
node bin/wireframe.mjs --model plate --out plate.svg
npm run check:visibility
```

See [WIREFRAME.md](WIREFRAME.md) for the design, the edge classification, the
per-segment occlusion algorithm, the export contract, verification, and
limitations.

## Current API

`src/scene.js` exports `group`, `rectangle`, `circle`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract. They do not substitute for browser rendering; use the demo to inspect the actual output.

The wireframe tool's tests additionally cover mesh welding/orientation, edge
classification, per-segment occlusion against a brute-force depth scan, SVG vs.
preview equality, determinism, degenerate projections, importers, and the demo
wiring (through a DOM stub). Its demo could not be launched in a real browser
from this sandbox; the page and its modules were syntax-checked and exercised
through the DOM stub instead.
