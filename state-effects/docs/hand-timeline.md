# Hand-calculated timeline

This is the reconciliation sheet for `fixtures/hand-timeline.json`. Every number below was
computed by hand first and then confirmed against `node src/cli.ts
fixtures/hand-timeline.json --at 0,449,450,999,1000,1499,1500,2000,2500,2700`; the same
expectations are locked into `tests/hand-timeline.test.ts`.

Base attributes: **moveSpeed 100, attack 50, armor 0.**

## The scenario

| Effect | Group (mode) | Source | Duration | Ranking | Persistent modifiers | Periodic tick |
| --- | --- | --- | --- | --- | --- | --- |
| `cloak` (披风) | speed (independent) | cloak | 1500ms | — | moveSpeed +10 | every 500ms: moveSpeed +2 (pulse) |
| `regen` (再生) | speed (independent) | regen | 2000ms | — | — | every 750ms: moveSpeed +5 (pulse) |
| `potion` (移速药) | speed (independent) | potion | 1200ms | — | moveSpeed +15 | — |
| `major` (强效攻击药) | attack (strongest) | elixir | 1000ms | 2 | attack +30 | — |
| `minor` (攻击卷轴) | attack (strongest) | scroll | 2500ms | 1 | attack +11 | — |
| `haste` (疾行) | haste (independent) | boots | 1000ms | — | armor +20 | every 300ms: armor +3 (pulse) |

Scheduled events: apply cloak/regen/major/minor/haste at 0ms; `clear effect "haste"` at
450ms; apply potion at 1500ms.

## Ordering rules exercised

- Expiry at time `T` runs **before** apply at `T` (phase 1 vs phase 3). So at 1500ms the
  cloak's +10 leaves first, and only then does the potion's +15 land.
- A tick at time `T` runs **after** apply at `T` (phase 4), and only if the layer has not
  expired at `T`. The cloak's 1000ms tick still happens; its 1500ms tick does not, because
  the layer ends at 1500ms in phase 1.
- A `clear` between ticks removes the layer, so the next scheduled tick never fires. The
  haste layer ticks at 300ms; its 600ms tick is cancelled by the clear at 450ms.
- Within a `strongest` group only the top rank contributes; the weaker layer stays alive but
  suppressed, and takes over the moment the best layer expires.

## Case 1 — same-millisecond expiry plus a new source

Hand computation around 1500ms:

```
before 1500: speed layers = cloak (expires 1500)       moveSpeed = 100 + 10 = 110
1500 phase 1: cloak expires ->                            moveSpeed = 100
1500 phase 3: potion applied (+15) ->                      moveSpeed = 100 + 15 = 115
1500 phase 4: regen ticks (pulse only, not persisted) ->   moveSpeed stays 115
```

| Time | Phase order at that ms | Selected speed layers | moveSpeed |
| --- | --- | --- | --- |
| 1499ms | — | cloak L1 | **110** |
| 1500ms | expire L1 → apply potion L6 → tick L2 | potion L6 | **115** |
| 1501ms | — | potion L6 | **115** |

The answer to the motivating question: the potion's value is **not** part of the pre-expiry
step. The clock moves to 1500, the cloak is gone, and only then does the potion count. If a
designer expects `100 + 10 + 15 = 125` at 1500ms, that expectation is wrong under this
contract and the report shows exactly why (expire record then apply record).

## Case 2 — strongest layer ends while the runner-up is alive

Hand computation for the attack group:

```
0..999 ms   major(rank 2) selected        attack = 50 + 30 = 80     (minor suppressed)
1000 ms     major expires; minor remains  attack = 50 + 11 = 61
```

| Time | Selected attack layers | Suppressed | attack |
| --- | --- | --- | --- |
| 999ms | major L3 | minor L4 | **80** |
| 1000ms | minor L4 | — | **61** |
| 1499ms | minor L4 | — | **61** |

The expiry record at 1000ms is immediately followed by recomputation: `minor` becomes the
selected layer in the same record, no separate "promotion" event is needed.

## Case 3 — clear between two periodic ticks

Hand computation for the haste layer (300ms period, 1000ms duration):

```
300 ms  tick #1 fires; next tick would be 600 ms
450 ms  clear effect "haste" removes L5
600 ms  nothing: the layer is gone, so no tick
```

| Time | Layer L5 alive? | armor | Last / next tick |
| --- | --- | --- | --- |
| 300ms | yes (just ticked) | **20** | last 300, next 600 |
| 449ms | yes | **20** | last 300, next 600 |
| 450ms | no (cleared) | **0** | — |
| 600ms | no | **0** | — |

If the clear had no target (`clear all`), every layer would be removed at 450ms; that is a
different, explicitly requested behaviour and carries a `WARN_CLEAR_ALL` warning.

## Full event order

```
0     apply E0..E4   (all five starting effects)
300   tick  L5       haste #1 (armor pulse 23)
450   clear E5       haste L5 removed
500   tick  L1       cloak #1 (moveSpeed pulse 112)
750   tick  L2       regen #1 (moveSpeed pulse 115)
1000  expire L3      major; attack drops 80 -> 61
1000  tick  L1       cloak #2 (moveSpeed pulse 112, attack 61)
1500  expire L1      cloak; moveSpeed drops 115 -> 100 in the same step
1500  apply  E6      potion L6; moveSpeed 100 -> 115
1500  tick  L2       regen #2 (moveSpeed pulse 120)
2000  expire L2      regen ends
2500  expire L4      minor ends; attack 61 -> 50
2700  expire L6      potion ends; moveSpeed 115 -> 100
```

## Attribute checkpoints

| Time | moveSpeed | attack | armor | Reason |
| --- | --- | --- | --- | --- |
| 0 | 110 | 80 | 20 | cloak+regen=+10, major=+30, haste=+20 |
| 449 | 110 | 80 | 20 | nothing has changed |
| 450 | 110 | 80 | 0 | haste cleared |
| 999 | 110 | 80 | 0 | major still active |
| 1000 | 110 | 61 | 0 | major expired, minor now selected |
| 1499 | 110 | 61 | 0 | cloak still alive |
| 1500 | 115 | 61 | 0 | cloak expired, potion applied |
| 2000 | 115 | 61 | 0 | regen expired |
| 2500 | 115 | 50 | 0 | minor expired |
| 2700 | 100 | 50 | 0 | potion expired |

## Pulse values are reported, not accumulated

Each tick recomputes a one-off value against the *persisted* attributes just before the tick
and never stores it. For example at 750ms the regen tick reports `moveSpeed 115`, but the
persisted value stays `110`; the attribute at 1000ms is still `110`, not `115 + 5`. This
matches the "periodic trigger" reading of the effect definition — a temporary pulse or an
observable proc — and is called out in every tick record.

If a designer intends the pulse to persist, model it as an `apply` from a dedicated
short-lived effect or a separate stack layer rather than as a tick modifier.
