# Source origin

This ducking tool was written for this GSB2 task set on 2026-12-01. It is
original code in this repository, not copied or forked from an upstream audio
library or podcast editor.

It deliberately uses no third-party packages: the RIFF/WAVE codec, the gain
envelope, the interval parser and the SVG plot are all implemented from the
format/specification. The synthetic fixtures in `fixtures/audio/` are generated
by `fixtures/synthesize.js` (sine tones only) and can be regenerated with
`npm run fixtures`.

The tool runs entirely offline. It does not perform speech recognition: narration
intervals are supplied by the editor, either as a text/JSON file or inline text.
