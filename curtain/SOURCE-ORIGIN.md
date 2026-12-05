# Source origin

This curtain physics preview was written for this GSB2 task set in December 2026.
It is original code in this repository: a from-scratch Verlet / position-based
dynamics solver with no third-party runtime packages and no copied engine code.
The four replay scenarios and the example scene JSON are synthetic and do not
represent a real game level, organization, or person.

TypeScript is executed via Node's built-in type stripping (`node:module`
`stripTypeScriptTypes`) and the same API builds the browser `dist/` output, so
no npm package needs to be installed or downloaded.
