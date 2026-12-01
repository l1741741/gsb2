// Gear-train solver for the clocktower puzzle.
//
// Every mount on one shaft turns at the same rate (the cogs are coaxial).
// A mesh is active only when both of its mounts carry a cog. An external mesh
// reverses direction and scales speed by the tooth ratio:
//
//     omega_other = -omega_own * teeth_own / teeth_other
//
// A group of shafts joined by active meshes is a rigid component. If a closed
// loop inside the component disagrees with that propagation (wrong tooth
// product, or an odd number of external meshes), the component jams. The
// crank then refuses to turn, and no dial in that component counts as usable.
//
// All rates are exact rational turns per crank turn. Nothing here uses
// floating point.

import { ONE, rat, mul, div, neg, eql, sign } from './rational.js';

function buildUnionFind(shaftIds) {
  const parent = new Map(shaftIds.map((id) => [id, id]));
  const find = (id) => {
    let current = id;
    while (parent.get(current) !== current) current = parent.get(current);
    let cursor = id;
    while (parent.get(cursor) !== current) {
      const next = parent.get(cursor);
      parent.set(cursor, current);
      cursor = next;
    }
    return current;
  };
  const union = (a, b) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootA, rootB);
  };
  return { find, union };
}

function pathToRoot(parents, shaftId) {
  const path = [shaftId];
  let current = shaftId;
  const visited = new Set([shaftId]);
  while (true) {
    const link = parents.get(current);
    if (!link) break;
    current = link.from;
    if (visited.has(current)) break;
    visited.add(current);
    path.push(current);
  }
  return path;
}

// Turn the conflicting edge (from, to) plus the BFS tree into a readable loop:
// from -> ... -> common ancestor -> ... -> to -> from.
function describeCycle(parents, from, to, meshId) {
  const fromPath = pathToRoot(parents, from); // from ... root
  const toPath = pathToRoot(parents, to); // to ... root
  const toIndex = new Map(toPath.map((shaftId, index) => [shaftId, index]));
  const common = fromPath.find((shaftId) => toIndex.has(shaftId));
  if (common === undefined) return null;

  const fromLeg = fromPath.slice(0, fromPath.indexOf(common) + 1);
  const toLeg = toPath.slice(0, toIndex.get(common)).reverse();
  const shaftIds = [...fromLeg, ...toLeg];
  const meshIds = [];
  for (let index = 0; index < fromLeg.length - 1; index += 1) {
    meshIds.push(parents.get(fromLeg[index]).meshId);
  }
  for (let index = toLeg.length - 1; index >= 0; index -= 1) {
    meshIds.push(parents.get(toLeg[index]).meshId);
  }
  meshIds.push(meshId);
  return { shaftIds: [...shaftIds, from], meshIds };
}

export function resolveMounted(level, placement) {
  const cogs = new Map(level.cogs.map((cog) => [cog.id, cog]));
  const mounted = new Map();
  for (const mount of level.mounts) {
    if (mount.fixedTeeth !== undefined) {
      mounted.set(mount.id, { teeth: mount.fixedTeeth, cogId: null, fixed: true });
      continue;
    }
    const cogId = placement.get(mount.id);
    if (cogId === undefined || cogId === null) continue;
    const cog = cogs.get(cogId);
    if (!cog) throw new RangeError(`placement references unknown cog ${cogId}`);
    mounted.set(mount.id, { teeth: cog.teeth, cogId, fixed: false });
  }
  return { mounted, cogs };
}

export function solveMechanism(level, placement = new Map()) {
  const { mounted } = resolveMounted(level, placement);
  const mountsById = new Map(level.mounts.map((mount) => [mount.id, mount]));

  const activeMeshes = [];
  for (const mesh of level.meshes) {
    const a = mounted.get(mesh.a);
    const b = mounted.get(mesh.b);
    if (!a || !b) continue;
    const mountA = mountsById.get(mesh.a);
    const mountB = mountsById.get(mesh.b);
    activeMeshes.push({
      id: mesh.id,
      aId: mesh.a,
      bId: mesh.b,
      aShaft: mountA.shaft,
      bShaft: mountB.shaft,
      aTeeth: a.teeth,
      bTeeth: b.teeth,
    });
  }

  const shaftIds = level.shafts.map((shaft) => shaft.id);
  const unionFind = buildUnionFind(shaftIds);
  const neighbours = new Map(shaftIds.map((id) => [id, []]));
  for (const mesh of activeMeshes) {
    unionFind.union(mesh.aShaft, mesh.bShaft);
    neighbours.get(mesh.aShaft).push({
      other: mesh.bShaft,
      ownTeeth: mesh.aTeeth,
      otherTeeth: mesh.bTeeth,
      meshId: mesh.id,
      outMount: mesh.aId,
      inMount: mesh.bId,
    });
    neighbours.get(mesh.bShaft).push({
      other: mesh.aShaft,
      ownTeeth: mesh.bTeeth,
      otherTeeth: mesh.aTeeth,
      meshId: mesh.id,
      outMount: mesh.bId,
      inMount: mesh.aId,
    });
  }

  const groups = new Map();
  for (const shaft of level.shafts) {
    const root = unionFind.find(shaft.id);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(shaft.id);
  }

  const crankShaftId = level.crank.shaft;
  const shaftOmega = new Map();
  const shaftComponent = new Map();
  const componentList = [];

  let componentIndex = 0;
  for (const members of groups.values()) {
    const componentId = `component-${componentIndex}`;
    componentIndex += 1;
    const start = members.includes(crankShaftId) ? crankShaftId : members[0];
    const parents = new Map([[start, null]]);
    const omega = new Map([[start, ONE]]);
    const queue = [start];
    const conflicts = [];
    let cycle = null;

    while (queue.length > 0) {
      const shaftId = queue.shift();
      for (const edge of neighbours.get(shaftId)) {
        const expected = neg(mul(omega.get(shaftId), div(rat(edge.ownTeeth), rat(edge.otherTeeth))));
        if (!omega.has(edge.other)) {
          omega.set(edge.other, expected);
          parents.set(edge.other, { from: shaftId, meshId: edge.meshId });
          queue.push(edge.other);
        } else if (!eql(omega.get(edge.other), expected)) {
          conflicts.push({
            meshId: edge.meshId,
            mountIds: [edge.outMount, edge.inMount],
            between: [shaftId, edge.other],
            expected,
            actual: omega.get(edge.other),
          });
          if (!cycle) cycle = describeCycle(parents, shaftId, edge.other, edge.meshId);
        }
      }
    }

    const containsCrank = members.includes(crankShaftId);
    const locked = conflicts.length > 0;
    const component = {
      id: componentId,
      shaftIds: members,
      status: locked ? 'locked' : containsCrank ? 'driven' : 'idle',
      conflicts,
      cycle,
      containsCrank,
      rootShaftId: start,
    };
    componentList.push(component);

    for (const shaftId of members) {
      shaftOmega.set(shaftId, omega.get(shaftId));
      shaftComponent.set(shaftId, component);
    }
  }

  const shafts = new Map();
  for (const shaft of level.shafts) {
    const component = shaftComponent.get(shaft.id);
    const omega = shaftOmega.get(shaft.id) ?? ONE;
    const usable = component.status === 'driven';
    shafts.set(shaft.id, {
      shaftId: shaft.id,
      componentId: component.id,
      status: component.status,
      omega: usable ? omega : null,
      // Only a driven component has a meaningful turns-per-crank value;
      // idle components are scaled arbitrarily by the traversal.
      relativeOmega: usable ? omega : null,
      direction: usable ? sign(omega) : 0,
      turnsPerCrank: usable ? omega : null,
      locked: component.status === 'locked',
    });
  }

  const dials = new Map();
  for (const dial of level.dials) {
    const shaft = shafts.get(dial.shaft);
    const sense = dial.sense ?? 1;
    const ticksPerCrank = shaft.status === 'driven'
      ? mul(shaft.omega, rat(dial.period * sense))
      : null;
    dials.set(dial.id, {
      dialId: dial.id,
      shaftId: dial.shaft,
      status: shaft.status,
      ticksPerCrank,
      period: dial.period,
      direction: ticksPerCrank ? sign(ticksPerCrank) : 0,
      usable: shaft.status === 'driven',
    });
  }

  const crankComponent = shaftComponent.get(crankShaftId);
  const crank = {
    shaftId: crankShaftId,
    mountId: level.crank.mount,
    status: crankComponent.status,
    locked: crankComponent.status === 'locked',
    omega: crankComponent.status === 'locked' ? null : shaftOmega.get(crankShaftId),
    componentId: crankComponent.id,
  };

  return {
    activeMeshes,
    shafts,
    dials,
    components: componentList,
    crank,
    locked: crank.locked,
    jam: componentList.filter((component) => component.status === 'locked'),
  };
}
