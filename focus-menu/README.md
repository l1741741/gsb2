# Focus Menu Checker

A local, dependency-light TypeScript rule tool for the gamepad item menu. It reads
a layout plus a recorded key/layout timeline from JSON, replays it step by step,
and reports the focus, scroll range and selection reason at every step. A small
browser preview draws the recorded run and lets you pause or seek.

## What it answers

- Which item receives focus, and why (author override, override fallback, relative
  position, restore, page fallback).
- Which scroll offset the group needs so the focused item is visible, and its
  bounded range.
- Whether a jump to step *n* gives exactly the same result as playing from 0.
- Why focus landed on an item that is not on screen: hidden/disabled items are
  skipped, and an off-window item is still reachable by relative position; the
  preview then scrolls it into view.

## Layout JSON

```json
{
  "id": "inventory-a",
  "initialFocusId": "item-shield",
  "groups": [
    {
      "id": "grid",
      "role": "items",
      "rect": { "x": 24, "y": 96, "width": 912, "height": 330 },
      "scroll": { "axis": "y", "contentWidth": 912, "contentHeight": 470, "margin": 8 }
    },
    {
      "id": "confirm",
      "role": "overlay",
      "rect": { "x": 248, "y": 150, "width": 464, "height": 216 },
      "overrides": { "up": null, "left": null }
    }
  ],
  "focusables": [
    { "id": "item-shield", "groupId": "grid", "label": "小盾", "rect": { "x": 744, "y": 344, "width": 136, "height": 80 } },
    { "id": "dlg-confirm", "groupId": "confirm", "label": "确认丢弃", "rect": { "x": 248, "y": 132, "width": 184, "height": 48 } }
  ],
  "overlay": { "id": "confirm-delete", "groupId": "confirm", "initialFocusId": "dlg-confirm" },
  "restoreFallback": { "kind": "firstAvailable", "groupId": "grid" }
}
```

- Item `rect` values are in the group's content space; navigation converts them to
  page space. `scroll.contentWidth/Height` are the full content sizes.
- `overrides` map a direction to an item id. `null` blocks the direction. An item's
  override wins over the group's. Directions without an override use relative
  position.
- `visible: false` on an item or group removes it from every candidate list.
  `disabled` does the same. Hidden wins over disabled when both are set.
- `restoreFallback` is used when a restore target was deleted and its group has no
  usable candidate. `{ "kind": "none" }` leaves focus empty; `item` picks a named
  item; `firstAvailable` picks the first registered usable item of a group.

## Timeline JSON

Events carry a non-negative `at` in milliseconds and are ordered by it. Out-of-order
recordings are rejected instead of sorted, because silently repairing order makes
"as recorded" and "sorted" disagree.

```json
{ "at": 0, "type": "key", "key": "accept", "note": "open confirm" }
```

Keys are `up`, `down`, `left`, `right`, `accept`, `back`. Layout updates are atomic
deltas:

```json
{ "at": 10, "type": "layout", "ops": [{ "op": "removeItem", "itemId": "item-shield" }] }
```

Ops: `addItem`, `removeItem`, `setItemDisabled`, `setItemVisible`, `setItemRect`,
`setItemOverrides`, `setGroupDisabled`, `setGroupVisible`, `setGroupRect`,
`setGroupOverrides`. A rejected op leaves the layout and focus untouched and is
reported on the step.

## Rules

- Relative selection uses a tuple: perpendicular overlap first (same row/column
  wins), then edge gap along the direction, then the other gap, then center
  distance², then registration order. This is deterministic and documented in
  `src/geometry.ts`.
- Scroll offsets are minimal: an item already fully visible does not move the
  viewport; otherwise the smallest offset that brings it inside the margin is
  used, clamped to `[0, content - window]`.
- While the confirm layer is open, directions only see the layer's group. The
  layer's items are not eligible while the layer is closed.
- Back returns to the item focused when the layer opened. If it is gone, the
  nearest remaining item in the same group (center distance², registration order
  tie-break) is chosen; if that group has none, the page fallback is used. A layout
  update that removes the focused item follows the same restore chain.

## Commands

```sh
npm install
npm test          # typechecked rule tests, includes seek-vs-play equality
npm run typecheck
npm run scenario:a
npm run scenario:b
npm run preview   # builds, then serves: http://localhost:4174/preview/
```

`npm test` runs `node --test` directly on the `.ts` tests; Node 22 strips the types.
`npm run build` emits `dist/` (library plus preview), which the browser preview imports.

## Included recordings

- **scenario-a** — starts on the last row (only reachable by scrolling), Accept opens
  the confirm layer on its own last row, the pre-open item is deleted while the
  layer is open, Back falls back to the nearest same-group item, then the recording
  moves left/up and right along the category strip until an item beyond the strip
  window is focused and scrolled into view.
- **scenario-b** — a right override points at a disabled item, so the step reports
  the unusable override and the relative-position fallback. Also covers a
  group-level override, a hidden item, and a page fallback after the focused group
  is hidden.

## Scope

This is a static-analysis/preview tool. It does not render the production UI or
drive a real gamepad; it replays recorded inputs against the same rules. Browser
rendering is illustrative, and the tests verify the rule engine, not pixel output.
