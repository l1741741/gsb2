// Sample model for the flattening tool, in millimetres.
//
// Three situations in one file:
//
//   `vault` — ONE large coplanar panel tilted 30° about X, built as a 4x8 grid
//   (60 x 100 mm). Its two halves are numbered independently: every vertex on
//   the seam row (u = 30 mm) is emitted twice and each half references only its
//   own copy. Under the positional welding tolerance the halves join into ONE
//   plate. The panel has an interior rectangular hole (30 x 25 mm) straddling
//   the seam, plus a three-cell L-shaped notch at the high-u/high-w corner
//   (concave outline). Expected: one plate, net area 4687.5 mm², 60 x 100.
//
//   `fold` — a 15 x 100 mm strip attached along the vault's u = 60 mm edge but
//   rotated 3° away from the vault plane. Outside the default 0.5° coplanarity
//   tolerance, so it stays a SEPARATE plate (area 1500). Its seam vertices are
//   fresh duplicates at the same positions.
//
//   `fin` — three triangles sharing one physical edge (a non-manifold edge).
//   The edge is never crossed; each triangle becomes its own plate.

const D = Math.PI / 180;
const VAULT_ROWS = 4;
const VAULT_COLS = 8;
const VAULT_U_STEP = 15;
const VAULT_W_STEP = 12.5;
const HOLE = { i0: 1, i1: 3, j0: 3, j1: 5 }; // cells i=1,2 x j=3,4 → 30 x 25 mm
const NOTCH_CELLS = [[3, 7], [3, 6], [2, 7]]; // L-shaped bite, 3 cells
const FOLD_DEG = 3;
const FOLD_LENGTH = 15;

export function sampleObjText() {
  const lines = ['# plate-unfold sample — units: mm', 'o sample-vault'];
  let vertexCount = 0;
  const emit = (point) => {
    lines.push(`v ${n(point[0])} ${n(point[1])} ${n(point[2])}`);
    vertexCount += 1;
    return vertexCount - 1;
  };
  const group = (name) => lines.push(`g ${name}`);
  // OBJ face indices are 1-based; `emit` returns 0-based.
  const face = (...indices) => lines.push(`f ${indices.map((index) => index + 1).join(' ')}`);

  const ex = [Math.cos(30 * D), Math.sin(30 * D), 0];
  const ez = [0, 0, 1];
  const gridPoint = (i, j) => [i * VAULT_U_STEP * ex[0], i * VAULT_U_STEP * ex[1], j * VAULT_W_STEP];
  const gridIndex = new Map();
  // i === 2 is the duplicated seam: the `left` and `right` copies are separate
  // vertex numbers at identical positions.
  const at = (i, j, seamSide = 'left') => {
    const key = `${i},${j},${i === 2 ? seamSide : 'any'}`;
    if (!gridIndex.has(key)) gridIndex.set(key, emit(gridPoint(i, j)));
    return gridIndex.get(key);
  };

  const inHole = (i, j) => i >= HOLE.i0 && i < HOLE.i1 && j >= HOLE.j0 && j < HOLE.j1;
  const notchSet = new Set(NOTCH_CELLS.map(([i, j]) => `${i},${j}`));
  const inNotch = (i, j) => notchSet.has(`${i},${j}`);

  for (let i = 0; i < VAULT_ROWS; i += 1) {
    const seamSide = i < 2 ? 'left' : 'right';
    for (let j = 0; j < VAULT_COLS; j += 1) {
      if (inHole(i, j) || inNotch(i, j)) continue;
      const a = at(i, j, seamSide);
      const b = at(i + 1, j, seamSide);
      const c = at(i + 1, j + 1, seamSide);
      const d = at(i, j + 1, seamSide);
      if ((i + j) % 2 === 0) {
        face(a, b, c);
        face(a, c, d);
      } else {
        face(a, b, d);
        face(b, c, d);
      }
    }
  }

  // ---- fold strip: fresh duplicates at the same seam positions.
  group('fold');
  const rotateZ = (v, angle) => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return [c * v[0] - s * v[1], s * v[0] + c * v[1], v[2]];
  };
  const tilted = rotateZ(ex, FOLD_DEG * D);
  const seam = [];
  const tips = [];
  for (let j = 0; j <= VAULT_COLS; j += 1) {
    const base = gridPoint(VAULT_ROWS, j);
    seam.push(emit(base));
    tips.push(emit([base[0] + tilted[0] * FOLD_LENGTH, base[1] + tilted[1] * FOLD_LENGTH, base[2] + tilted[2] * FOLD_LENGTH]));
  }
  for (let j = 0; j < VAULT_COLS; j += 1) {
    // Quad s0, t0, t1, s1: same winding sense as the vault so the shared seam
    // edge is traversed in the opposite direction from the vault side.
    face(seam[j], tips[j], tips[j + 1]);
    face(seam[j], tips[j + 1], seam[j + 1]);
  }

  // ---- non-manifold fin: three triangles sharing edge p0-p1 (z from 60 to 90).
  // None of the three triangle planes is perpendicular to the default reference
  // up (0,1,0), so this section does not accidentally trigger the fallback path.
  group('fin');
  const p0 = emit([0, -15, 60]);
  const p1 = emit([0, -15, 90]);
  const apexA = emit([15, -35, 70]);
  const apexB = emit([-15, -35, 80]);
  const apexC = emit([0, -35, 75]);
  face(p0, p1, apexA);
  face(p0, p1, apexB);
  face(p0, p1, apexC);

  return lines.join('\n');
}

function n(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * Expected geometry for the sample, computed from the generator constants
 * rather than by running the analyser.
 */
export function sampleExpectations() {
  const vaultWidth = VAULT_ROWS * VAULT_U_STEP;
  const vaultHeight = VAULT_COLS * VAULT_W_STEP;
  const cellArea = VAULT_U_STEP * VAULT_W_STEP;
  const holeCells = (HOLE.i1 - HOLE.i0) * (HOLE.j1 - HOLE.j0);
  const holeArea = holeCells * cellArea;
  const notchArea = NOTCH_CELLS.length * cellArea;
  const netArea = vaultWidth * vaultHeight - holeArea - notchArea;

  const ex = [Math.cos(30 * D), Math.sin(30 * D), 0];
  const holeCenterU = ((HOLE.i0 + HOLE.i1) / 2) * VAULT_U_STEP;
  const holeCenterW = ((HOLE.j0 + HOLE.j1) / 2) * VAULT_W_STEP;

  const vaultCells = VAULT_ROWS * VAULT_COLS - holeCells - NOTCH_CELLS.length;
  const vaultFaces = vaultCells * 2;
  const foldFaces = VAULT_COLS * 2;
  const firstFoldFace = vaultFaces + 1;
  const firstFinFace = vaultFaces + foldFaces + 1;

  return {
    units: 'mm',
    tolerance: 0.05,
    angleToleranceDeg: 0.5,
    vault: {
      width: vaultWidth,
      height: vaultHeight,
      outerArea: vaultWidth * vaultHeight - notchArea,
      holeArea,
      notchArea,
      netArea,
      holeCentroid3D: [ex[0] * holeCenterU, ex[1] * holeCenterU, holeCenterW],
      faceCount: vaultFaces,
    },
    fold: {
      width: FOLD_LENGTH,
      height: vaultHeight,
      area: FOLD_LENGTH * vaultHeight,
      bendDeg: FOLD_DEG,
      firstFace: firstFoldFace,
      faceCount: foldFaces,
    },
    fin: {
      firstFace: firstFinFace,
      faces: [firstFinFace, firstFinFace + 1, firstFinFace + 2],
      areas: [
        0.5 * 30 * 25, // base 30 mm, apexA 25 mm perpendicular
        0.5 * 30 * 25, // base 30 mm, apexB 25 mm perpendicular
        0.5 * 30 * 20, // base 30 mm, apexC 20 mm perpendicular
      ],
    },
  };
}
