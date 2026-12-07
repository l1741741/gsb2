// Orbit camera: yaw/pitch/dolly around a target point. The camera owns no DOM;
// the app feeds it pointer deltas so the math stays testable.

import { mat4LookAt, mat4Perspective, vec3Normalize } from './math.js';

const DEG = Math.PI / 180;

export class OrbitCamera {
  constructor({ fovY = 45 * DEG, near = 0.1, far = 100 } = {}) {
    this.fovY = fovY;
    this.near = near;
    this.far = far;
    this.minRadius = 2;
    this.maxRadius = 24;
    this.reset({ eye: [3, 2.4, 5], center: [0, 0, 0] });
  }

  reset({ eye, center }) {
    this.center = [...center];
    const offset = [eye[0] - center[0], eye[1] - center[1], eye[2] - center[2]];
    this.radius = Math.hypot(offset[0], offset[1], offset[2]);
    this.yaw = Math.atan2(offset[0], offset[2]);
    this.horizontal = Math.hypot(offset[0], offset[2]);
    this.pitch = Math.atan2(offset[1], this.horizontal);
    this.#clampAngles();
  }

  rotate(deltaYaw, deltaPitch) {
    this.yaw += deltaYaw;
    this.pitch += deltaPitch;
    this.#clampAngles();
  }

  dolly(factor) {
    this.radius = Math.min(this.maxRadius, Math.max(this.minRadius, this.radius * factor));
  }

  eye() {
    const horizontal = this.radius * Math.cos(this.pitch);
    return [
      this.center[0] + Math.sin(this.yaw) * horizontal,
      this.center[1] + Math.sin(this.pitch) * this.radius,
      this.center[2] + Math.cos(this.yaw) * horizontal,
    ];
  }

  viewMatrix() {
    return mat4LookAt(this.eye(), this.center, [0, 1, 0]);
  }

  projectionMatrix(aspect) {
    return mat4Perspective(this.fovY, aspect, this.near, this.far);
  }

  // Unit ray from the eye through a normalized device point.
  rayForNdc(ndcX, ndcY, aspect) {
    const tangent = Math.tan(this.fovY / 2);
    const eye = this.eye();
    const forward = vec3Normalize([
      this.center[0] - eye[0],
      this.center[1] - eye[1],
      this.center[2] - eye[2],
    ]);
    const right = vec3Normalize([forward[2], 0, -forward[0]]);
    const up = [
      right[1] * forward[2] - right[2] * forward[1],
      right[2] * forward[0] - right[0] * forward[2],
      right[0] * forward[1] - right[1] * forward[0],
    ];
    const dx = ndcX * aspect * tangent;
    const dy = ndcY * tangent;
    const direction = vec3Normalize([
      forward[0] + right[0] * dx + up[0] * dy,
      forward[1] + right[1] * dx + up[1] * dy,
      forward[2] + right[2] * dx + up[2] * dy,
    ]);
    return { origin: eye, direction };
  }

  #clampAngles() {
    const limit = 89 * DEG;
    this.pitch = Math.min(limit, Math.max(-limit, this.pitch));
  }
}
