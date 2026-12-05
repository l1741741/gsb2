# Canvas Scene Renderer

A dependency-free JavaScript sample for drawing a small 2D scene graph with the browser's Canvas 2D API. It is intentionally a compact starting codebase, not a full game engine.

## Requirements

- Node.js 20 or newer for tests.
- A modern browser for the visual demo.
- No third-party packages or remote assets.

## Verify

From this directory:

```sh
npm test            # Node test runner: scene renderer tests + motion tool TS tests
npm run typecheck   # strict TypeScript check for motion/
npm run build:web   # build the motion tool browser runtime into motion/web/runtime/
npm run demo        # builds the motion runtime, then serves this directory on http://localhost:4173
```

- Canvas scene baseline demo: open `http://localhost:4173/demo/`.
- **动作过渡校样工具（Motion Transition Proofer，TypeScript）**: open `http://localhost:4173/motion/web/` after `npm run demo`. It imports second-marked root/heading/foot text clips (different periods/sample intervals, loop-crossing contacts), scrubs a switch from any source phase with a selectable target and duration, and compares plain blending against support-foot-preserving results on a world-space ground trajectory with anchor / target-landing / conflict diagnostics. See [`motion/README.md`](./motion/README.md) for the text format, solver semantics and the built-in straight-run → seam-turn sample (179°→-179° crossing, loop-crossing single-foot contact, two-foot constraint conflict).

The server runs from the renderer directory so it can serve both `demo/` and `motion/` modules. The demos use only local JavaScript/TypeScript and Canvas primitives; the motion browser runtime is produced by a zero-dependency build script using Node's built-in TypeScript stripping.

## Current API

`src/scene.js` exports `group`, `rectangle`, `circle`, and `sprite` factories. Nodes can have local position, rotation, scale, opacity, visibility, and z-index. Groups draw children in ascending z-index order; equal z-index values retain insertion order.

`src/renderer.js` exports `CanvasRenderer`. A renderer accepts a Canvas 2D context and draws a root node. It clears the canvas by default; `render(root, { clear: false })` draws without clearing. The renderer does not provide a camera, update loop, input system, animation system, tile map, or asset loader.

## Evidence

The unit tests use a recording Canvas 2D context to verify the renderer's command contract. They do not substitute for browser rendering; use the demo to inspect the actual output.
