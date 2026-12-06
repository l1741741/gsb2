# Source origin

The material-proof toolchain was written for this GSB2 task set on 2026-12-07. It is
original code in this repository, not copied or forked from an engine or third-party
project. It deliberately uses only JavaScript built-ins (Float32Array, zlib in Node,
CompressionStream/createImageBitmap in the browser) and the WebGL2 API, with no
external packages or remote assets. The roughness propagation follows the public
Toksvig (2004) normal-variance idea described in the README; the implementation is
original. The generated test charts are synthetic and do not represent a real
organization, location, or production material.
