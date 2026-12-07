# Canvas Scene Renderer

A dependency-free JavaScript sample for drawing a small 2D scene graph with the browser's Canvas 2D API. It is intentionally a compact starting codebase, not a full game engine.

## Requirements

- Node.js 20 or newer for tests and the CLI.
- A modern browser for the visual demo and the proofing workbench.
- No third-party packages or remote assets.

## Parallax proofing workbench（视差三层校样台）

For the interactive exhibit label's three-layer split (far / mid / near), this
directory also ships a dependency-free local proofing tool:

- Web workbench: start `npm run demo`, then open <http://localhost:4173/proof/>.
  It loads the bundled three-layer sample automatically; you can also open a
  local project folder containing `project.json` + PNGs.
- CLI first-gap analysis: `npm run proof` writes `out/proof/first-gap-composite.png`,
  `first-gap-diagnostic.png`, `report.json`, and `trace.csv`.
- Regenerate the deterministic sample art/manifest: `npm run sample`
  (the `pretest` hook runs it automatically).
- Full manual, manifest schema, coordinate contract, and the sample's
  pixel-coordinate margin walkthrough:
  [`docs/PROOF-TOOL.md`](docs/PROOF-TOOL.md) and
  [`samples/parallax/PATH-NOTES.md`](samples/parallax/PATH-NOTES.md).

The proofing core lives in `src/parallax/` and is shared by the browser UI and
the Node CLI, so preview, path detection, and exported PNGs use the same
coordinate mapping and pixel buffers.

## Verify

From this directory:

```sh
npm test
npm run demo
```

Open `http://localhost:4173/demo/` to inspect the static scene. The server runs from the renderer directory so it can serve both `demo/` and `src/` modules. The demo uses only local JavaScript and Canvas primitives.

The parallax proofing workbench is at `http://localhost:4173/proof/`; run `npm run proof` for the headless first-gap report and PNGs.

## Current API

`src/scene.js` exports `group`, `rectangle`, `circle`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract. They do not substitute for browser rendering; use the demo to inspect the actual output.
