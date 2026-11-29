# Source origin

The blackout drill was written for this GSB2 task set on 2026-11-29. It is original code in this repository:
the rules engine, level data, render mapping, replay format, tests, and demo were authored here, not copied
or forked from an upstream game or puzzle implementation.

The package reuses the in-repo Canvas 2D scene renderer under `../renderer` (same repository, same task set)
and adds two scene node kinds (`text`, `polyline`) to it. It uses no third-party packages, fonts, images,
network calls, or other external assets. The three levels and their built-in winning replays are fictional
training scenarios and do not represent a real organization, facility, or operating procedure.
