import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DensityGrid, uniformDensities } from '../src/density-grid.js';
import { boxSolid, cylinderSolid } from '../src/solids.js';
import { createScene, sceneFromJSON } from '../src/scene.js';
import { traceRay } from '../src/integrator.js';

const origin = [0, 1, 6];
const dir = [0, 0, -1];
const baseOptions = { extinction: 1.0, maxDistance: 60, background: null };

function uniformGrid(name, density, color, box = { origin: [-4, 0, -4], size: [8, 4, 8] }) {
  const dimensions = [8, 4, 8];
  return new DensityGrid({
    name,
    dimensions,
    densities: uniformDensities(dimensions, density),
    color,
    ...box,
  });
}

describe('integrator: transparency and Beer-Lambert attenuation', () => {
  it('keeps empty space fully transparent', () => {
    const scene = createScene({ grids: [], solids: [] });
    const report = traceRay(origin, dir, scene, baseOptions);
    assert.equal(report.alpha, 0);
    assert.equal(report.transmittance, 1);
    assert.deepEqual(report.color, [0, 0, 0]);
  });

  it('produces analytical Beer-Lambert transmittance through uniform fog', () => {
    // Ray crosses the full 8-unit depth at density 0.5: tau = 0.5 * 8.
    const scene = createScene({ grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8])] });
    const report = traceRay(origin, dir, scene, { ...baseOptions, stepSize: 0.4 });
    const expected = Math.exp(-0.5 * 8);
    assert.ok(Math.abs(report.transmittance - expected) < 1e-9,
      `got ${report.transmittance}, expected ${expected}`);
    assert.ok(Math.abs(report.totalFogLength - 8) < 1e-7);
  });

  it('does not thicken when the step count doubles', () => {
    const scene = createScene({ grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8])] });
    const coarse = traceRay(origin, dir, scene, { ...baseOptions, stepSize: 0.4 });
    const fine = traceRay(origin, dir, scene, { ...baseOptions, stepSize: 0.2 });
    const ultra = traceRay(origin, dir, scene, { ...baseOptions, stepSize: 0.1 });
    assert.ok(Math.abs(coarse.transmittance - fine.transmittance) < 1e-9);
    assert.ok(Math.abs(fine.transmittance - ultra.transmittance) < 1e-9);
    assert.ok(Math.abs(coarse.alpha - fine.alpha) < 1e-9);
    // And still matches the closed-form answer.
    assert.ok(Math.abs(ultra.transmittance - Math.exp(-4)) < 1e-7);
  });

  it('attenuates more strongly with longer optical path', () => {
    const shortScene = createScene({
      grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8],
        { origin: [-4, 0, -2], size: [8, 4, 2] })],
    });
    const longScene = createScene({
      grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8],
        { origin: [-4, 0, -6], size: [8, 4, 6] })],
    });
    const short = traceRay(origin, dir, shortScene, baseOptions);
    const long = traceRay(origin, dir, longScene, baseOptions);
    assert.ok(long.transmittance < short.transmittance);
  });
});

describe('integrator: opaque surfaces', () => {
  it('terminates the ray at a solid and blocks fog behind it', () => {
    const blocking = boxSolid({
      name: 'wall',
      // Wall slab occupies z in [-1.5, -1]; the ray from z=6 enters at t=7.
      minCorner: [-4, 0, -1.5],
      maxCorner: [4, 4, -1],
      color: [0.9, 0.2, 0.2],
    });
    // Fog extends well behind the wall.
    const fog = uniformGrid('fog', 0.5, [0.8, 0.8, 0.8]);
    const scene = createScene({ grids: [fog], solids: [blocking] });
    const report = traceRay(origin, dir, scene, { ...baseOptions, stepSize: 0.25 });

    assert.ok(report.solidHit);
    assert.equal(report.solidHit.name, 'wall');
    assert.ok(Math.abs(report.solidHit.t - 7) < 1e-9);
    // No transmittance survives an opaque surface.
    assert.equal(report.finalTransmittance, 0);
    assert.equal(report.alpha, 1);
    // Fog runs from z=4 to the wall at z=-1: exactly 5 units in front.
    assert.ok(Math.abs(report.totalFogLength - 5) < 1e-7);
    const expectedAtSurface = Math.exp(-0.5 * 5);
    assert.ok(Math.abs(report.transmittanceAtSurface - expectedAtSurface) < 1e-9);
    // Uniform fog contributes its own source color, then the wall color
    // arrives weighted by the transmittance left at the surface.
    const expectedRed = (1 - expectedAtSurface) * 0.8 + expectedAtSurface * 0.9;
    assert.ok(Math.abs(report.color[0] - expectedRed) < 1e-9);
  });

  it('is intersected by cylinder solids', () => {
    const column = cylinderSolid({
      name: 'column',
      base: [0, 0, -3],
      height: 4,
      radius: 0.5,
      color: [0.7, 0.7, 0.7],
    });
    const scene = createScene({ solids: [column] });
    const report = traceRay(origin, dir, scene, baseOptions);
    assert.ok(report.solidHit);
    assert.equal(report.solidHit.kind, 'cylinder');
    // Nearest hit on the cylinder side wall is 9 - 0.5 units away.
    assert.ok(Math.abs(report.solidHit.t - 8.5) < 1e-9);
  });

  it('misses a solid beside the ray and keeps the background transparent', () => {
    const column = cylinderSolid({
      name: 'column',
      base: [3, 0, -3],
      height: 4,
      radius: 0.5,
      color: [0.7, 0.7, 0.7],
    });
    const report = traceRay(origin, dir, createScene({ solids: [column] }), baseOptions);
    assert.equal(report.solidHit, null);
    assert.equal(report.alpha, 0);
  });
});

describe('integrator: overlapping colored fog regions', () => {
  function overlappingScene(swap = false) {
    // Cool region z in [-4, 0], warm region z in [-2, 2]; overlap z in [-2, 0].
    const cool = uniformGrid('cool', 0.4, [0.2, 0.4, 0.9],
      { origin: [-4, 0, -4], size: [8, 4, 4] });
    const warm = uniformGrid('warm', 0.4, [0.9, 0.4, 0.1],
      { origin: [-4, 0, -2], size: [8, 4, 4] });
    return createScene({ grids: swap ? [warm, cool] : [cool, warm] });
  }

  it('adds optical depth in the overlap and reports each grid length', () => {
    const report = traceRay(origin, dir, overlappingScene(),
      { ...baseOptions, stepSize: 0.2 });
    // Each region is 4 units deep along the ray; 2 of those units overlap.
    assert.ok(Math.abs(report.gridReports[0].geometricLength - 4) < 1e-7);
    assert.ok(Math.abs(report.gridReports[1].geometricLength - 4) < 1e-7);
    const expectedTau = 0.4 * 4 + 0.4 * 4;
    assert.ok(Math.abs(report.transmittance - Math.exp(-expectedTau)) < 1e-7);
  });

  it('is independent of the input order of the grids', () => {
    const a = traceRay(origin, dir, overlappingScene(false),
      { ...baseOptions, stepSize: 0.17 });
    const b = traceRay(origin, dir, overlappingScene(true),
      { ...baseOptions, stepSize: 0.17 });
    assert.deepEqual(b.gridReports.map((g) => g.name), ['warm', 'cool']);
    assert.ok(Math.abs(a.transmittance - b.transmittance) < 1e-12);
    assert.deepEqual(a.color, b.color);
    assert.equal(a.alpha, b.alpha);
  });

  it('blends overlap color by relative extinction instead of whitening', () => {
    // Two fully coincident, equal-density regions: at high optical depth the
    // accumulated color must converge on the plain average of the two colors,
    // never on their additive sum clamped to white.
    const box = { origin: [-4, 0, -4], size: [8, 4, 8] };
    const blue = uniformGrid('blue', 0.9, [0.2, 0.4, 0.9], box);
    const orange = uniformGrid('orange', 0.9, [0.9, 0.4, 0.1], box);
    const report = traceRay(origin, dir, createScene({ grids: [blue, orange] }),
      { ...baseOptions, stepSize: 0.2 });
    const average = [(0.2 + 0.9) / 2, 0.4, (0.9 + 0.1) / 2];
    for (let channel = 0; channel < 3; channel += 1) {
      assert.ok(Math.abs(report.color[channel] - average[channel]) < 0.01,
        `channel ${channel}: got ${report.color[channel]}, expected ${average[channel]}`);
    }
    // Additive compositing would have saturated every channel to 1.
    assert.ok(Math.max(...report.color) < 0.6);
  });

  it('survives a scene JSON round trip unchanged', () => {
    const scene = overlappingScene();
    const restored = sceneFromJSON({
      name: scene.name,
      grids: scene.grids.map((g) => g.toJSON()),
      solids: scene.solids.map((s) => s.toJSON()),
    });
    const a = traceRay(origin, dir, scene, baseOptions);
    const b = traceRay(origin, dir, restored, baseOptions);
    assert.ok(Math.abs(a.transmittance - b.transmittance) < 1e-12);
    assert.deepEqual(a.color, b.color);
  });
});

describe('integrator: clip plane and ray origin inside fog', () => {
  it('cuts the volume at the clip plane and reports the clip point', () => {
    const scene = createScene({ grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8])] });
    const full = traceRay(origin, dir, scene, baseOptions);
    const clipped = traceRay(origin, dir, scene, {
      ...baseOptions,
      clipPlane: { axis: 2, position: -1 },
    });
    assert.equal(clipped.clipped, true);
    assert.ok(clipped.totalFogLength < full.totalFogLength);
    assert.deepEqual(clipped.clipPoint[2], -1);
    assert.equal(clipped.solidHit, null);
    assert.equal(clipped.alpha, 1 - clipped.transmittance);
  });

  it('integrates correctly when the camera starts inside the medium', () => {
    const inside = [0, 1, 1];
    const scene = createScene({ grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8])] });
    const report = traceRay(inside, dir, scene, { ...baseOptions, stepSize: 0.3 });
    // From z=1 to the far face z=-4: 5 units inside the fog.
    assert.ok(Math.abs(report.totalFogLength - 5) < 1e-7);
    assert.ok(Math.abs(report.transmittance - Math.exp(-2.5)) < 1e-7);
  });

  it('renders the opaque background when one is configured', () => {
    const scene = createScene({ grids: [uniformGrid('fog', 0.5, [0.9, 0.9, 0.9])] });
    const report = traceRay(origin, dir, scene, {
      ...baseOptions,
      background: [0.1, 0.2, 0.3],
    });
    assert.equal(report.alpha, 1);
    assert.equal(report.finalTransmittance, 0);
    // Background survives weighted by the remaining transmittance.
    assert.ok(Math.abs(report.color[2] - Math.exp(-4) * 0.3) > 1e-6);
  });

  it('reports a clipped, empty ray when the origin is on the removed side', () => {
    const scene = createScene({ grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8])] });
    // Ray points away from the kept half-space: empty result, no surface.
    const away = traceRay([0, 1, -6], dir, scene, {
      ...baseOptions,
      clipPlane: { axis: 2, position: 0 },
    });
    assert.equal(away.clipped, true);
    assert.equal(away.totalFogLength, 0);
    assert.equal(away.alpha, 0);
    assert.equal(away.solidHit, null);

    // Ray toward the kept half-space crosses the plane behind its start; the
    // reported clip point lies exactly on the plane along the ray's line.
    const toward = traceRay([0, 1, -6], [0, 0, 1], scene, {
      ...baseOptions,
      clipPlane: { axis: 2, position: 0 },
    });
    assert.equal(toward.clipped, true);
    assert.ok(Math.abs(toward.clipPoint[2]) < 1e-9);
  });

  it('keeps the solid visible when it sits in front of the clip plane', () => {
    // Wall at z=-1 (7 units out), clip plane behind it at z=-3: the wall must
    // still terminate the ray and no clip point should appear.
    const wall = boxSolid({
      name: 'wall',
      minCorner: [-4, 0, -1.5],
      maxCorner: [4, 4, -1],
      color: [0.9, 0.2, 0.2],
    });
    const scene = createScene({
      grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8])],
      solids: [wall],
    });
    const report = traceRay(origin, dir, scene, {
      ...baseOptions,
      clipPlane: { axis: 2, position: -3 },
    });
    assert.ok(report.solidHit);
    assert.equal(report.solidHit.name, 'wall');
    assert.equal(report.clipped, false);
    assert.equal(report.finalTransmittance, 0);
  });

  it('never lets fog behind an opaque column leak through', () => {
    // Fog spans z in [-8, 8]; the column front face is at z=-2.5, i.e. t=8.5
    // from an origin at z=6. Fog behind the column must contribute nothing.
    const dims = [8, 4, 16];
    const deepFog = new DensityGrid({
      name: 'deep-fog',
      origin: [-4, 0, -8],
      size: [8, 4, 16],
      dimensions: dims,
      densities: uniformDensities(dims, 0.5),
      color: [0.8, 0.8, 0.8],
    });
    const column = cylinderSolid({
      name: 'column',
      base: [0, 0, -3],
      height: 4,
      radius: 0.5,
      color: [0.7, 0.7, 0.7],
    });
    const blocked = traceRay([0, 1, 6], dir,
      createScene({ grids: [deepFog], solids: [column] }),
      { ...baseOptions, stepSize: 0.2 });
    assert.equal(blocked.solidHit.name, 'column');
    assert.ok(Math.abs(blocked.solidHit.t - 8.5) < 1e-9);
    assert.ok(Math.abs(blocked.totalFogLength - 8.5) < 1e-7);
    assert.ok(Math.abs(blocked.transmittanceAtSurface - Math.exp(-4.25)) < 1e-7);
    assert.equal(blocked.finalTransmittance, 0);

    // A parallel ray missing the column integrates the full in-fog stretch
    // (z=6 down to z=-8, 14 units), proving the truncation is the solid.
    const free = traceRay([3, 1, 6], dir,
      createScene({ grids: [deepFog], solids: [column] }),
      { ...baseOptions, stepSize: 0.2 });
    assert.equal(free.solidHit, null);
    assert.ok(Math.abs(free.totalFogLength - 14) < 1e-7);
    assert.ok(Math.abs(free.transmittance - Math.exp(-7)) < 1e-7);
  });

  it('places every reported clip point exactly on the clip plane', () => {
    const scene = createScene({ grids: [uniformGrid('fog', 0.5, [0.8, 0.8, 0.8])] });
    // Ray starts on the kept side and exits through the plane.
    const exiting = traceRay(origin, dir, scene, {
      ...baseOptions,
      clipPlane: { axis: 2, position: -1 },
    });
    assert.equal(exiting.clipped, true);
    assert.ok(Math.abs(exiting.clipPoint[2] - -1) < 1e-9);
    // Ray starts on the removed side but heads back into the kept half-space.
    const entering = traceRay([0, 1, -6], [0, 0, 1], scene, {
      ...baseOptions,
      clipPlane: { axis: 2, position: 0 },
    });
    assert.equal(entering.clipped, true);
    assert.ok(Math.abs(entering.clipPoint[2]) < 1e-9);
  });
});
