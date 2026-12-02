# Source origin

The `avdelivery` tool in this repository was written for this GSB2 task set on
2026-12-03. It is original code, not copied or forked from another project.
It has no third-party runtime dependencies: it uses only the Python standard
library and invokes the system `ffmpeg`/`ffprobe` binaries.

The self-test clips and marker tones are generated at run time by the tool
itself; no external media fixtures are included. The example manifest under
`example/` is illustrative and does not reference real footage.
