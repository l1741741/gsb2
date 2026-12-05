import { add, cross, normalize, scale, sub } from './math-utils.js';

const DEG = Math.PI / 180;

/**
 * Orbit camera with spherical controls: yaw/pitch around a target point,
 * plus dolly distance. Generates an orthonormal right-handed view frame and
 * pinhole camera rays through normalized screen coordinates.
 */
export class OrbitCamera {
  constructor({ position, target, fovDegrees = 55, aspect = 1 }) {
    this.target = [...target];
    const offset = sub(position, target);
    this.distance = Math.hypot(offset[0], offset[1], offset[2]);
    // Spherical angles: yaw around +Y, pitch above the horizontal plane.
    this.yaw = Math.atan2(offset[0], offset[2]);
    this.horizontal = Math.hypot(offset[0], offset[2]);
    this.pitch = Math.atan2(offset[1], this.horizontal);
    this.fov = fovDegrees * DEG;
    this.aspect = aspect;
  }

  get position() {
    const horizontal = this.distance * Math.cos(this.pitch);
    return [
      this.target[0] + horizontal * Math.sin(this.yaw),
      this.target[1] + this.distance * Math.sin(this.pitch),
      this.target[2] + horizontal * Math.cos(this.yaw),
    ];
  }

  rotate(deltaYaw, deltaPitch) {
    this.yaw += deltaYaw;
    this.pitch = Math.min(
      Math.max(this.pitch + deltaPitch, -1.45),
      1.45,
    );
  }

  dolly(factor) {
    this.distance = Math.min(Math.max(this.distance * factor, 0.4), 80);
  }

  pan(deltaRight, deltaUp) {
    const frame = this.frame();
    this.target = add(
      this.target,
      add(scale(frame.right, deltaRight), scale(frame.up, deltaUp)),
    );
  }

  setView({ position, target }) {
    this.target = [...target];
    const offset = sub(position, target);
    this.distance = Math.hypot(offset[0], offset[1], offset[2]);
    this.yaw = Math.atan2(offset[0], offset[2]);
    this.horizontal = Math.hypot(offset[0], offset[2]);
    this.pitch = Math.atan2(offset[1], this.horizontal);
  }

  frame() {
    const position = this.position;
    const forward = normalize(sub(this.target, position));
    const worldUp = [0, 1, 0];
    const right = normalize(cross(forward, worldUp));
    const up = cross(right, forward);
    return { position, forward, right, up };
  }

  /**
   * Ray for a normalized screen point (u, v) in [-1, 1], with positive v up.
   */
  rayAt(u, v) {
    const { position, forward, right, up } = this.frame();
    const tanHalfFov = Math.tan(this.fov * 0.5);
    const dir = normalize(add(
      forward,
      add(
        scale(right, u * tanHalfFov * this.aspect),
        scale(up, v * tanHalfFov),
      ),
    ));
    return { origin: position, dir };
  }

  toJSON() {
    return {
      position: this.position,
      target: [...this.target],
      fovDegrees: this.fov / DEG,
      aspect: this.aspect,
    };
  }
}
