# Source origin

This heightmap-to-normal-map tool was written for this GSB2 task set on 2026-11-29. It is original code in this repository, not copied or forked from an upstream normal-map generator, image library, or game engine.

The PNG codec is a from-scratch implementation of the subset of the PNG specification needed here (8-bit, non-interlaced color types 0/2/4/6), with inflate/deflate injected so the same pure core runs under Node (node:zlib) and the browser (CompressionStream/DecompressionStream). No third-party packages are used. The generated plane, ramp, and seam-crossing wave patterns are synthetic test fixtures and do not represent a real physical tile or product.
