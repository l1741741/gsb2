# Canvas Scene Renderer

A dependency-free sample for drawing a small 2D scene graph with the browser's Canvas 2D API, plus a block-streaming lifecycle page. It is intentionally a compact starting codebase, not a full game engine.

## Requirements

- Node.js 22.6 or newer for tests (TypeScript files run directly through Node's type stripping; the compiler only typechecks and emits the demo).
- A modern browser for the visual demo.
- No remote assets. The only dev dependencies are `typescript` and `@types/node`.

## Verify

From this directory:

```sh
npm install
npm test               # node --test (renderer, block loader, replay script)
npm run typecheck      # tsc --noEmit
npm run check:blocks   # replay every checkpoint and report counts/state
npm run demo           # build + serve http://localhost:4173/
```

Open `http://localhost:4173/demo/` for the static scene, or
`http://localhost:4173/demo/blocks/` for the block loading lifecycle page
(see `demo/blocks/README.md`). The server runs from the renderer directory so
it can serve `demo/`, `src/`, and the compiled `dist/`.

## Current API

`src/scene.js` exports `group`, `rectangle`, `circle`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

`src/blocks/` (TypeScript) exports `BlockScene`, `ManualClock`, and the types
behind the block-loading lifecycle: residency by focus plus neighbours, stable
entity ids with a single visible instance, stale-read rejection, persistent
entity state, and failure/retry. `demo/blocks/README.md` describes the rules and
controls.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract. They do not substitute for browser rendering; use the demo to inspect the actual output. The block loader and replay tests exercise the lifecycle logic headlessly; the preview page is the visual check of the same state.

