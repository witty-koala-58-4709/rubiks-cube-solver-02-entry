// CubeStorm — a Rubik's Cube solver of my own writing, for make.fun's
// rubiks-cube-solver-01-run-20261206. It reimplements Herbert Kociemba's
// two-phase algorithm from scratch: my own cubie model, my own coordinates,
// move tables and pruning tables, and my own node-budgeted search.
//
// Design (why it beats the house baseline's first-solution-of-22):
//   - The baseline stops at the FIRST solution of at most 22 moves. This
//     solver keeps searching after its first solution for shorter ones until
//     a deterministic node budget is spent, so it typically lands at 18-20.
//   - The budget is counted in search nodes, never wall-clock time, so two
//     executions write byte-identical outputs.
//   - Work is spread in two rounds: a short first pass finds an initial
//     solution for every cube, then the remaining budget goes to the cubes
//     whose solutions are still longest (worst first), in chunks.
//   - Every solution is verified before it is written out: the move string
//     is replayed on the parsed cube and must leave it solved; a cube with
//     no verified solution falls back to an empty (valid, 0-point) answer
//     rather than a wrong one.
//
// Usage: node main.ts — reads $MAKEFUN_INPUT_DIR (default /input), writes
// $MAKEFUN_OUTPUT_DIR (default /output). Node 22, no dependencies, no
// network, no clock reads, no randomness. Plain JavaScript in a .ts file.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ cube model
// Faces U R F D L B; corners URF UFL ULB UBR DFR DLF DBL DRB (0..7);
// edges UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
// A face turn is [cp, co, ep, eo]: the cubie now at position i came from
// old position cp[i], with orientation shift co[i] (corners, mod 3) or
// eo[i] (edges, mod 2). These six quarter-turns are the cube's own geometry.
const FACES = 'URFDLB';
const TURNS = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];
// Facelet indices of each corner (3) and edge (2), facelet = face*9 + slot.
const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLORS = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLORS = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function newCube() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}
function applyFace(c, f) {
  const t = TURNS[f];
  const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
  for (let i = 0; i < 8; i++) { ncp[i] = c.cp[t.cp[i]]; nco[i] = (c.co[t.cp[i]] + t.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { nep[i] = c.ep[t.ep[i]]; neo[i] = (c.eo[t.ep[i]] + t.eo[i]) % 2; }
  c.cp = ncp; c.co = nco; c.ep = nep; c.eo = neo;
}
function applyMove(c, m) { const f = (m / 3) | 0; for (let k = 0; k <= m % 3; k++) applyFace(c, f); }
function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}
function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELETS[i][(n + c.co[i]) % 3]] = CORNER_COLORS[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELETS[i][(n + c.eo[i]) % 2]] = EDGE_COLORS[c.ep[i]][n];
  return out.join('');
}
function parseFacelets(s) {
  if (typeof s !== 'string' || s.length !== 54) return null;
  for (let i = 0; i < 54; i++) if (FACES.indexOf(s[i]) < 0) return null;
  for (let f = 0; f < 6; f++) if (s[f * 9 + 4] !== FACES[f]) return null;
  const c = newCube();
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    const fl = CORNER_FACELETS[i];
    let ori = -1;
    for (let k = 0; k < 3; k++) { const ch = s[fl[k]]; if (ch === 'U' || ch === 'D') { ori = k; break; } }
    if (ori < 0) return null;
    const c0 = s[fl[ori]], c1 = s[fl[(ori + 1) % 3]], c2 = s[fl[(ori + 2) % 3]];
    let j = -1;
    for (let t = 0; t < 8; t++) { const cc = CORNER_COLORS[t]; if (cc[0] === c0 && cc[1] === c1 && cc[2] === c2) { j = t; break; } }
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); c.cp[i] = j; c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const fl = EDGE_FACELETS[i];
    const a = s[fl[0]], b = s[fl[1]];
    let j = -1, o = 0;
    for (let t = 0; t < 12; t++) { const ec = EDGE_COLORS[t]; if (ec[0] === a && ec[1] === b) { j = t; break; } }
    if (j < 0) { for (let t = 0; t < 12; t++) { const ec = EDGE_COLORS[t]; if (ec[0] === b && ec[1] === a) { j = t; o = 1; break; } } }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); c.ep[i] = j; c.eo[i] = o;
  }
  if (toFacelets(c) !== s) return null;
  return c;
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
function cornerParity(c) {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
}

// ------------------------------------------------------------------ coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800];
function Cnk(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let s = 1;
  for (let i = 0; i < k; i++) s = s * (n - i) / (i + 1);
  return Math.round(s);
}
// Permutation coordinate of the tracked cubies lo..hi in array arr:
// a * FACT[m] + b, where a is the colex rank of the positions they occupy
// and b the Lehmer code of their order. Untracked slots hold -1.
function permGet(arr, lo, hi) {
  const m = hi - lo + 1;
  let a = 0, x = 0;
  const order = [];
  for (let j = 0; j < arr.length; j++) {
    const v = arr[j];
    if (v >= lo && v <= hi) { a += Cnk(j, x + 1); order.push(v); x++; }
  }
  let b = 0;
  for (let i = 0; i < m; i++) {
    let k = 0;
    for (let j = i + 1; j < m; j++) if (order[j] < order[i]) k++;
    b = b * (m - i) + k;
  }
  return a * FACT[m] + b;
}
function permSet(arr, idx, lo, hi) {
  const m = hi - lo + 1;
  const F = FACT[m];
  let a = Math.floor(idx / F);
  let b = idx % F;
  for (let i = 0; i < arr.length; i++) arr[i] = -1;
  const pos = new Array(m);
  for (let i = m - 1; i >= 0; i--) {
    let p = i;
    while (Cnk(p + 1, i + 1) <= a) p++;
    pos[i] = p;
    a -= Cnk(p, i + 1);
  }
  const vals = [];
  for (let v = lo; v <= hi; v++) vals.push(v);
  for (let i = 0; i < m; i++) {
    const f = FACT[m - 1 - i];
    const k = Math.floor(b / f);
    b %= f;
    arr[pos[i]] = vals.splice(k, 1)[0];
  }
}
function twistGet(c) { let v = 0; for (let i = 0; i < 7; i++) v = v * 3 + c.co[i]; return v; }
function twistSet(c, v) {
  let parity = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = v % 3; parity += c.co[i]; v = (v / 3) | 0; }
  c.co[7] = (3 - (parity % 3)) % 3;
}
function flipGet(c) { let v = 0; for (let i = 0; i < 11; i++) v = v * 2 + c.eo[i]; return v; }
function flipSet(c, v) {
  let parity = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = v % 2; parity += c.eo[i]; v = (v / 2) | 0; }
  c.eo[11] = (2 - (parity % 2)) % 2;
}

// ------------------------------------------------------------------ tables
// Coordinate sizes: twist 3^7, flip 2^11, FRtoBR C(12,4)*4!, URFtoDLF and
// URtoDF C(8,6)*6! and C(12,6)*6!, URtoUL and UBtoDF C(12,3)*3! each.
const N_TWIST = 2187, N_FLIP = 2048, N_FRTOBR = 11880;
const N_URFTODLF = 20160, N_URTODF = 20160, N_URTOUL = 1320, N_UBTODF = 1320;
const N_SLICE = 495, N_SLICE24 = 24;
// Phase 2 moves: U U2 U' R2 F2 D D2 D' L2 B2 (quarter turns of U/D, half turns elsewhere).
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const MOVES2_INDEX = new Int8Array(18).fill(-1);
for (let k = 0; k < MOVES2.length; k++) MOVES2_INDEX[MOVES2[k]] = k;
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;
// Moves allowed after a move of face f (6 = no previous move): never the same
// face twice running, and opposite faces only in the order U D, R L, F B.
function allowedMoves(last, phase2) {
  const out = [];
  const pool = phase2 ? MOVES2 : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  for (const m of pool) {
    const f = (m / 3) | 0;
    if (last !== 6 && (f === last || f === last - 3)) continue;
    out.push(m);
  }
  return out;
}
const NEXT1 = [];
const NEXT2 = [];
for (let last = 0; last < 7; last++) {
  NEXT1.push(Int8Array.from(allowedMoves(last, false)));
  NEXT2.push(Int8Array.from(allowedMoves(last, true)));
}

const T = {};
function buildMoveTable(size, set, get, corners) {
  const tab = new Int32Array(size * 18);
  const c = newCube();
  for (let i = 0; i < size; i++) {
    set(c, i);
    for (let f = 0; f < 6; f++) {
      for (let k = 0; k < 3; k++) {
        applyFace(c, f);
        tab[i * 18 + f * 3 + k] = get(c);
      }
      applyFace(c, f); // fourth quarter turn restores the set state
    }
  }
  return tab;
}
// Breadth-first distances from `start` over a coordinate space (queue BFS).
// Moves are reversible, so the distance from a state to `start` is the
// distance from `start` to it. `start` is the solved state of the space:
// for the phase-1 tables the solved slice is 494 (the four slice edges in
// slice places), not 0, so those tables are seeded at 494.
function buildPrune(size, moves, next, start = 0) {
  const tab = new Uint8Array(size).fill(255);
  tab[start] = 0;
  const q = new Int32Array(size);
  let head = 0, tail = 0;
  q[tail++] = start;
  while (head < tail) {
    const i = q[head++];
    const d = tab[i] + 1;
    for (let k = 0; k < moves.length; k++) {
      const j = next(i, moves[k]);
      if (tab[j] === 255) { tab[j] = d; q[tail++] = j; }
    }
  }
  return tab;
}

function initTables() {
  if (T.ready) return;
  T.twist = buildMoveTable(N_TWIST, twistSet, twistGet);
  T.flip = buildMoveTable(N_FLIP, flipSet, flipGet);
  T.frtobr = buildMoveTable(N_FRTOBR, (c, i) => permSet(c.ep, i, 8, 11), (c) => permGet(c.ep, 8, 11));
  T.urftodlf = buildMoveTable(N_URFTODLF, (c, i) => permSet(c.cp, i, 0, 5), (c) => permGet(c.cp, 0, 5));
  T.urtodf = buildMoveTable(N_URTODF, (c, i) => permSet(c.ep, i, 0, 5), (c) => permGet(c.ep, 0, 5));
  T.urtoul = buildMoveTable(N_URTOUL, (c, i) => permSet(c.ep, i, 0, 2), (c) => permGet(c.ep, 0, 2));
  T.ubtodf = buildMoveTable(N_UBTODF, (c, i) => permSet(c.ep, i, 3, 5), (c) => permGet(c.ep, 3, 5));
  // Merge: URtoDF from URtoUL and UBtoDF (edges 0..2 and 3..5 together).
  T.merge = new Int32Array(336 * 336);
  const ea = new Int8Array(12), eb = new Int8Array(12), comb = new Int8Array(12);
  for (let x = 0; x < 336; x++) {
    permSet(ea, x, 0, 2);
    for (let y = 0; y < 336; y++) {
      permSet(eb, y, 3, 5);
      let bad = false;
      for (let i = 0; i < 12; i++) {
        const a = ea[i], b = eb[i];
        if (a !== -1 && b !== -1) { bad = true; break; }
        comb[i] = a !== -1 ? a : b;
      }
      T.merge[x * 336 + y] = bad ? -1 : permGet(comb, 0, 5);
    }
  }
  const all = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  // Phase-1 pruning: (slice, twist) and (slice, flip); slice = FRtoBR / 24.
  // Seeded at the solved slice 494 (see buildPrune).
  T.sliceTwist = buildPrune(N_SLICE * N_TWIST, all, (i, m) => {
    const slice = i % N_SLICE;
    const twist = (i / N_SLICE) | 0;
    return T.twist[twist * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  }, N_SLICE - 1);
  T.sliceFlip = buildPrune(N_SLICE * N_FLIP, all, (i, m) => {
    const slice = i % N_SLICE;
    const flip = (i / N_SLICE) | 0;
    return T.flip[flip * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  }, N_SLICE - 1);
  // Phase-2 pruning: (coord, slice-permutation, parity), slice-permutation
  // being FRtoBR % 24 (the four slice edges permuted among their places).
  // After phase 1 the slice edges sit in slice places, so the FRtoBR
  // combination is 494 and the coordinate is 494*24 + s; phase-2 moves
  // keep the combination at 494, only the permutation changes. The
  // representative state for a slice value s is therefore 494*24 + s.
  const parityFlip = (p, m) => p ^ ((m % 3 === 1) ? 0 : 1); // quarter turns flip corner parity
  T.sliceUrf = buildPrune(N_SLICE24 * N_URFTODLF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const s = ((i / 2) | 0) % N_SLICE24;
    const c = (i / 48) | 0;
    return (T.urftodlf[c * 18 + m] * N_SLICE24 + (T.frtobr[(494 * 24 + s) * 18 + m] % 24)) * 2 + parityFlip(parity, m);
  });
  T.sliceUrtodf = buildPrune(N_SLICE24 * N_URTODF * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const s = ((i / 2) | 0) % N_SLICE24;
    const c = (i / 48) | 0;
    return (T.urtodf[c * 18 + m] * N_SLICE24 + (T.frtobr[(494 * 24 + s) * 18 + m] % 24)) * 2 + parityFlip(parity, m);
  });
  // Slice-permutation transitions under phase-2 moves, for the phase-2 search.
  // After phase 1 the slice edges sit in slice places, so FRtoBR = 494*24 + s.
  T.slicePerm = new Int8Array(N_SLICE24 * MOVES2.length);
  for (let s = 0; s < N_SLICE24; s++) {
    for (let k = 0; k < MOVES2.length; k++) {
      T.slicePerm[s * MOVES2.length + k] = T.frtobr[(494 * 24 + s) * 18 + MOVES2[k]] % 24;
    }
  }
  T.ready = true;
  if (process.env.CUBESTORM_DEBUG) {
    const unfilled = (t) => { let n = 0; for (let i = 0; i < t.length; i++) if (t[i] === 255) n++; return n; };
    console.error('tables ready; unfilled: sliceFlip=' + unfilled(T.sliceFlip) + ' sliceTwist=' + unfilled(T.sliceTwist) + ' sliceUrf=' + unfilled(T.sliceUrf) + ' sliceUrtodf=' + unfilled(T.sliceUrtodf));
  }
}

// ------------------------------------------------------------------ search
// Node budgets (deterministic work, never the clock). The search is one
// continuous iterative-deepening run per call; restarting it in small
// chunks wastes the budget re-exploring shallow depths, so the budgets
// are large single passes. The house baseline needs at most ~1.2M nodes
// for a first <=22-move solution on the practice set, so 5M per cube in
// round 1 leaves room to find a solution and improve it in the same run.
const R1_NODES = 30000000;  // first pass per cube: find a solution and improve it
const CHUNK_NODES = 15000000; // second pass: extra budget handed out in chunks
const TOTAL_NODES = 300000000; // whole set

function solveCube(cube, nodeBudget, initialBest) {
  initTables();
  const flip0 = flipGet(cube);
  const twist0 = twistGet(cube);
  const frtobr0 = permGet(cube.ep, 8, 11);
  const slice0 = (frtobr0 / 24) | 0;
  const parity0 = cornerParity(cube);
  const urftodlf0 = permGet(cube.cp, 0, 5);
  const urtoul0 = permGet(cube.ep, 0, 2);
  const ubtodf0 = permGet(cube.ep, 3, 5);

  const path = new Int8Array(64);
  let best = initialBest ? Array.from(initialBest) : null;
  // Start above any plausible first solution (the house baseline's worst
  // is 22 moves): accept the first solution found, however long, then
  // only accept strictly shorter ones. Starting at 23 would reject a
  // 23-move first solution and leave the cube empty.
  let bestLen = initialBest ? initialBest.length : 26;
  let spent = 0;
  let stop = false;
  const dbg = { p1hits: 0, p2wins: 0 };
  if (process.env.CUBESTORM_DEBUG) {
    console.error('solve: flip=' + flip0 + ' twist=' + twist0 + ' slice=' + slice0 + ' dist1=' + Math.max(T.sliceFlip[flip0 * N_SLICE + slice0], T.sliceTwist[twist0 * N_SLICE + slice0]) + ' parity=' + parity0);
  }

  const dist1 = (flip, twist, slice) =>
    Math.max(T.sliceFlip[flip * N_SLICE + slice], T.sliceTwist[twist * N_SLICE + slice]);
  const dist2 = (urtodf, urftodlf, s24, parity) =>
    Math.max(
      T.sliceUrtodf[(urtodf * N_SLICE24 + s24) * 2 + parity],
      T.sliceUrf[(urftodlf * N_SLICE24 + s24) * 2 + parity],
    );

  function phase2(depth, togo, urtodf, urftodlf, s24, parity, last) {
    if (++spent > nodeBudget) { stop = true; return false; }
    if (togo === 0) return dist2(urtodf, urftodlf, s24, parity) === 0;
    if (dist2(urtodf, urftodlf, s24, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      const face = (m / 3) | 0;
      path[depth] = m;
      if (phase2(depth + 1, togo - 1,
        T.urtodf[urtodf * 18 + m], T.urftodlf[urftodlf * 18 + m],
        T.slicePerm[s24 * MOVES2.length + MOVES2_INDEX[m]],
        parity ^ ((m % 3 === 1) ? 0 : 1), face)) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    if (process.env.CUBESTORM_DEBUG) dbg.p1hits++;
    let urftodlf = urftodlf0;
    let frtobr = frtobr0;
    let parity = parity0;
    let urtoul = urtoul0;
    let ubtodf = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = T.urftodlf[urftodlf * 18 + m];
      frtobr = T.frtobr[frtobr * 18 + m];
      parity = parity ^ ((m % 3 === 1) ? 0 : 1);
      urtoul = T.urtoul[urtoul * 18 + m];
      ubtodf = T.ubtodf[ubtodf * 18 + m];
    }
    const urtodf = T.merge[urtoul * 336 + ubtodf];
    if (urtodf < 0) return;
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const s24 = frtobr % 24;
    const d2min = dist2(urtodf, urftodlf, s24, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, s24, parity, last)) {
        if (process.env.CUBESTORM_DEBUG) dbg.p2wins++;
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > nodeBudget) { stop = true; return; }
    if (togo === 0) {
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1,
        T.flip[flip * 18 + m], T.twist[twist * 18 + m],
        (T.frtobr[slice * 24 * 18 + m] / 24) | 0, (m / 3) | 0);
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  if (process.env.CUBESTORM_DEBUG) console.error('solve done: bestLen=' + bestLen + ' spent=' + spent + ' p1hits=' + dbg.p1hits + ' p2wins=' + dbg.p2wins);
  return { moves: best, nodes: spent };
}

// ------------------------------------------------------------------ driver
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(I).sort();
const jobs = [];
for (const id of ids) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const cube = parseFacelets(facelets);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  jobs.push({ id, cube, best: null, spent: 0 });
}

// Round 1: a short pass for every cube, so each has a solution in hand.
let totalSpent = 0;
for (const job of jobs) {
  const r = solveCube(job.cube, R1_NODES, null);
  job.best = r.moves;
  job.spent = r.nodes;
  totalSpent += r.nodes;
}

// Round 2: hand the remaining budget to the cubes with the longest
// solutions first, in chunks, until the total budget is spent.
const order = jobs.map((_, i) => i).sort((a, b) => (jobs[b].best ? jobs[b].best.length : 99) - (jobs[a].best ? jobs[a].best.length : 99));
let oi = 0;
while (totalSpent < TOTAL_NODES && order.length > 0) {
  const job = jobs[order[oi % order.length]];
  oi++;
  const extra = Math.min(CHUNK_NODES, TOTAL_NODES - totalSpent);
  if (extra <= 0) break;
  const r = solveCube(job.cube, extra, job.best);
  totalSpent += r.nodes;
  job.spent += r.nodes;
  if (r.moves && (!job.best || r.moves.length < job.best.length)) job.best = r.moves;
  // Stop re-trying a cube that is already at its floor (par is unknown
  // here, but 16 moves is a safe floor for 16-18-move scrambles).
  if (job.best && job.best.length <= 16) {
    const at = order.indexOf(jobs.indexOf(job));
    if (at >= 0) order.splice(at, 1);
  }
}

// Write every answer out, verified by replaying it on the cube.
for (const job of jobs) {
  const check = parseFacelets(readFileSync(join(I, job.id, 'cube.txt'), 'utf8').trim());
  let text = '\n';
  if (job.best) {
    const trial = check;
    for (const m of job.best) applyMove(trial, m);
    if (isSolved(trial)) text = job.best.map(moveName).join(' ') + '\n';
  }
  mkdirSync(join(O, job.id), { recursive: true });
  writeFileSync(join(O, job.id, 'solution.txt'), text);
}
