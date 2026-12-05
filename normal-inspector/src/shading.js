// CPU shading model shared by the viewer shader (GLSL mirrors this math) and
// the unit tests: tangent-space normal -> world normal -> Lambert term.

import * as v from './vec3.js';

export function perturbNormal(frame, tsNormal) {
  return v.normalize(v.add(
    v.add(v.scale(frame.T, tsNormal[0]), v.scale(frame.B, tsNormal[1])),
    v.scale(frame.N, tsNormal[2]),
  ));
}

// Direction TO the light, world space, from UI angles in degrees.
export function lightDirection(azimuthDeg, elevationDeg) {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  return [Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)];
}

export function lambert(n, l) {
  return Math.max(0, v.dot(v.normalize(n), v.normalize(l)));
}
