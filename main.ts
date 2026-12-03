// Nonogram solver: exact line solving by dynamic programming, iterated to a fixed
// point, then deterministic probing (repeated to a fixed point) and depth-first
// search over whole-line placements (MRV: the line with the fewest consistent
// placements branches first). Propagation re-solves only lines touching a
// changed cell, so a probe trial or a branch costs the cascade it causes,
// not a full re-solve. Fully deterministic: no clock, no environment, no
// randomness. Work is budgeted by counted nodes / DP work, never by wall time,
// so two runs write identical bytes.
//
// Usage: node main.ts  (reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt)
// Local practice run: MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const PLACEMENT_CAP = 1000000000;
const NODE_CAP_GLOBAL = 500000;
const WORK_CAP_GLOBAL = 350000000;
const MAX_DEPTH = 200;

let nodesUsed = 0;
let nodesThisPuzzle = 0;
let nodeCapPuzzle = 20000;
let workUsed = 0;
let workThisPuzzle = 0;
let workCapPuzzle = 100000000;

function budgetLeft(): boolean {
  return (
    nodesUsed < NODE_CAP_GLOBAL &&
    workUsed < WORK_CAP_GLOBAL &&
    nodesThisPuzzle < nodeCapPuzzle &&
    workThisPuzzle < workCapPuzzle
  );
}

// ---------------------------------------------------------------------------
// Puzzle parsing
// ---------------------------------------------------------------------------

type Puzzle = {
  w: number;
  h: number;
  rowClues: number[][];
  colClues: number[][];
};

function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n');
  const head = (lines[0] ?? '').trim().split(/\s+/).map(Number);
  const w = head[0] as number;
  const h = head[1] as number;
  const clues: number[][] = [];
  for (let i = 1; i <= h + w; i++) {
    const s = (lines[i] ?? '').trim();
    if (s === '' || s === '0') clues.push([]);
    else clues.push(s.split(/\s+/).map(Number));
  }
  return { w, h, rowClues: clues.slice(0, h), colClues: clues.slice(h) };
}

// ---------------------------------------------------------------------------
// Exact line solver (DP over block placements)
// ---------------------------------------------------------------------------

type LineResult = {
  ok: boolean;
  forced: Int8Array; // 0 unknown, 1 filled, 2 empty, per cell
  placements: number; // consistent placements of this line, capped
};

function solveLine(clue: number[], known: Int8Array): LineResult {
  const n = known.length;
  const k = clue.length;
  workUsed += n * (k + 1) * 3;
  workThisPuzzle += n * (k + 1) * 3;

  const canFill = new Uint8Array(n);
  const canEmpty = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    canFill[i] = known[i] === EMPTY ? 0 : 1;
    canEmpty[i] = known[i] === FILLED ? 0 : 1;
  }
  // fillBad[i] = number of cells in [0, i) that cannot be filled.
  const fillBad = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) fillBad[i + 1] = fillBad[i] + (canFill[i] ? 0 : 1);

  const blockOk = (s: number, b: number): boolean => {
    const len = clue[b] as number;
    if (s + len > n) return false;
    if (fillBad[s + len] as number - (fillBad[s] as number) !== 0) return false;
    // A block that is not the last one needs an empty separator cell after it.
    if (b < k - 1 && !canEmpty[s + len]) return false;
    return true;
  };
  const nextPos = (s: number, b: number): number =>
    s + (clue[b] as number) + (b < k - 1 ? 1 : 0);

  // feas[b][pos]: blocks b..k-1 can be placed in cells [pos, n).
  const feas: Uint8Array[] = [];
  for (let b = 0; b <= k; b++) feas.push(new Uint8Array(n + 1));
  (feas[k] as Uint8Array)[n] = 1;
  for (let pos = n; pos >= 0; pos--) {
    for (let b = k; b >= 0; b--) {
      if (pos === n && b === k) continue;
      let ok = 0;
      if (pos < n && canEmpty[pos] && (feas[b] as Uint8Array)[pos + 1]) ok = 1;
      if (!ok && b < k && blockOk(pos, b) && (feas[b + 1] as Uint8Array)[nextPos(pos, b)])
        ok = 1;
      (feas[b] as Uint8Array)[pos] = ok;
    }
  }
  if (!(feas[0] as Uint8Array)[0]) {
    return { ok: false, forced: new Int8Array(n), placements: 0 };
  }

  // reach[b][pos]: state (pos, b) is reachable from (0, 0) by legal steps.
  const reach: Uint8Array[] = [];
  for (let b = 0; b <= k; b++) reach.push(new Uint8Array(n + 1));
  (reach[0] as Uint8Array)[0] = 1;
  for (let pos = 0; pos <= n; pos++) {
    for (let b = 0; b <= k; b++) {
      if (!(reach[b] as Uint8Array)[pos]) continue;
      if (pos < n && canEmpty[pos]) (reach[b] as Uint8Array)[pos + 1] = 1;
      if (b < k && blockOk(pos, b)) (reach[b + 1] as Uint8Array)[nextPos(pos, b)] = 1;
    }
  }

  // cnt[b][pos]: number of completions from state (pos, b), capped.
  const cnt: Float64Array[] = [];
  for (let b = 0; b <= k; b++) cnt.push(new Float64Array(n + 1));
  (cnt[k] as Float64Array)[n] = 1;
  for (let pos = n; pos >= 0; pos--) {
    for (let b = k; b >= 0; b--) {
      if (pos === n && b === k) continue;
      let c = 0;
      if (pos < n && canEmpty[pos]) c += (cnt[b] as Float64Array)[pos + 1];
      if (b < k && blockOk(pos, b)) c += (cnt[b + 1] as Float64Array)[nextPos(pos, b)];
      if (c > PLACEMENT_CAP) c = PLACEMENT_CAP;
      (cnt[b] as Float64Array)[pos] = c;
    }
  }

  // A cell can be filled iff some complete placement covers it; it can be empty
  // iff some complete placement leaves it empty. Forced = only one is possible.
  const forced = new Int8Array(n);
  const diff = new Int32Array(n + 1);
  for (let b = 0; b < k; b++) {
    for (let s = 0; s < n; s++) {
      if (
        (reach[b] as Uint8Array)[s] &&
        blockOk(s, b) &&
        (feas[b + 1] as Uint8Array)[nextPos(s, b)]
      ) {
        diff[s] += 1;
        diff[s + (clue[b] as number)] -= 1;
      }
    }
  }
  // A cell can be empty in some completion in two ways: as a skipped cell
  // (state (p, b) reachable and the rest placeable from p + 1), or as the
  // separator cell right after a placed block. The second case is easy to
  // miss: after a block ends at p - 1 the state is (p + 1, b + 1), never
  // (p, b), so the skip check alone would wrongly force such cells filled.
  const emptyOk = new Uint8Array(n);
  for (let b = 0; b <= k; b++) {
    for (let p = 0; p < n; p++) {
      if ((reach[b] as Uint8Array)[p] && canEmpty[p] && (feas[b] as Uint8Array)[p + 1]) {
        emptyOk[p] = 1;
      }
    }
  }
  for (let b = 0; b < k - 1; b++) {
    for (let s = 0; s < n; s++) {
      if (
        (reach[b] as Uint8Array)[s] &&
        blockOk(s, b) &&
        (feas[b + 1] as Uint8Array)[nextPos(s, b)]
      ) {
        emptyOk[s + (clue[b] as number)] = 1;
      }
    }
  }

  let run = 0;
  for (let p = 0; p < n; p++) {
    run += diff[p] as number;
    const filledPossible = run > 0;
    const emptyPossible = emptyOk[p] === 1;
    if (filledPossible && !emptyPossible) forced[p] = FILLED;
    else if (emptyPossible && !filledPossible) forced[p] = EMPTY;
    else if (!filledPossible && !emptyPossible)
      return { ok: false, forced, placements: 0 };
    else forced[p] = UNKNOWN;
  }
  return { ok: true, forced, placements: (cnt[0] as Float64Array)[0] };
}

// ---------------------------------------------------------------------------
// Propagation over the whole grid (dirty-line queues)
// ---------------------------------------------------------------------------

function range(n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(i);
  return out;
}

type PropStatus = 'solved' | 'stuck' | 'contradiction';

function propagate(
  grid: Int8Array,
  w: number,
  h: number,
  rowClues: number[][],
  colClues: number[][],
  // Lines to (re-)solve first. Null means all lines (initial full pass).
  // Callers that changed only a few cells pass just the lines touching them:
  // a probe trial or a branch then costs the cascade it causes, not a full
  // re-solve of every line, which is what makes probing affordable.
  dirtyRows: number[] | null = null,
  dirtyCols: number[] | null = null,
): PropStatus {
  const rowQ: number[] = [];
  const colQ: number[] = [];
  const rowInQ = new Uint8Array(h);
  const colInQ = new Uint8Array(w);
  for (const r of dirtyRows ?? range(h)) {
    if (!rowInQ[r]) {
      rowQ.push(r);
      rowInQ[r] = 1;
    }
  }
  for (const c of dirtyCols ?? range(w)) {
    if (!colInQ[c]) {
      colQ.push(c);
      colInQ[c] = 1;
    }
  }
  const rowCells = new Int8Array(w);
  const colCells = new Int8Array(h);
  let unknown = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) unknown++;

  const applyRow = (r: number): boolean => {
    for (let c = 0; c < w; c++) rowCells[c] = grid[r * w + c] as number;
    const res = solveLine(rowClues[r] as number[], rowCells);
    if (!res.ok) return false;
    for (let c = 0; c < w; c++) {
      const f = res.forced[c] as number;
      const idx = r * w + c;
      if (f !== UNKNOWN && grid[idx] === UNKNOWN) {
        grid[idx] = f;
        unknown--;
        if (!colInQ[c]) {
          colQ.push(c);
          colInQ[c] = 1;
        }
      }
    }
    return true;
  };

  const applyCol = (c: number): boolean => {
    for (let r = 0; r < h; r++) colCells[r] = grid[r * w + c] as number;
    const res = solveLine(colClues[c] as number[], colCells);
    if (!res.ok) return false;
    for (let r = 0; r < h; r++) {
      const f = res.forced[r] as number;
      const idx = r * w + c;
      if (f !== UNKNOWN && grid[idx] === UNKNOWN) {
        grid[idx] = f;
        unknown--;
        if (!rowInQ[r]) {
          rowQ.push(r);
          rowInQ[r] = 1;
        }
      }
    }
    return true;
  };

  while (rowQ.length > 0 || colQ.length > 0) {
    while (rowQ.length > 0) {
      const r = rowQ.pop();
      if (r === undefined) break;
      rowInQ[r] = 0;
      if (!applyRow(r)) return 'contradiction';
      if (unknown === 0) return 'solved';
    }
    while (colQ.length > 0) {
      const c = colQ.pop();
      if (c === undefined) break;
      colInQ[c] = 0;
      if (!applyCol(c)) return 'contradiction';
      if (unknown === 0) return 'solved';
    }
  }
  return unknown === 0 ? 'solved' : 'stuck';
}

// ---------------------------------------------------------------------------
// Placement enumeration for one line (used for branching)
// ---------------------------------------------------------------------------

function enumeratePlacements(
  clue: number[],
  known: Int8Array,
  limit: number,
): Int8Array[] {
  const n = known.length;
  const k = clue.length;
  const canFill = new Uint8Array(n);
  const canEmpty = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    canFill[i] = known[i] === EMPTY ? 0 : 1;
    canEmpty[i] = known[i] === FILLED ? 0 : 1;
  }
  const fillBad = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) fillBad[i + 1] = fillBad[i] + (canFill[i] ? 0 : 1);
  const out: Int8Array[] = [];
  const line = new Int8Array(n);
  line.fill(EMPTY);

  const rec = (pos: number, b: number): void => {
    if (out.length >= limit) return;
    if (b === k) {
      for (let i = pos; i < n; i++) if (!canEmpty[i]) return;
      out.push(line.slice());
      return;
    }
    if (pos >= n) return;
    if (canEmpty[pos]) {
      line[pos] = EMPTY;
      rec(pos + 1, b);
      if (out.length >= limit) return;
    }
    const len = clue[b] as number;
    if (pos + len <= n && (fillBad[pos + len] as number) - (fillBad[pos] as number) === 0) {
      const hasSep = b < k - 1;
      if (!hasSep || canEmpty[pos + len]) {
        for (let i = pos; i < pos + len; i++) line[i] = FILLED;
        if (hasSep) line[pos + len] = EMPTY;
        rec(pos + len + (hasSep ? 1 : 0), b + 1);
        for (let i = pos; i < pos + len; i++) line[i] = EMPTY;
      }
    }
  };
  rec(0, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Probing: when propagation stalls, try single unknown cells both ways on a
// scratch copy. A value that leads to contradiction is ruled out for real;
// a value that solves the puzzle is adopted. Bounded by the same work budget
// (each trial counts as a search node) and by a cap on probed cells, so the
// cost stays deterministic and small.
// ---------------------------------------------------------------------------

const PROBE_MAX_CELLS = 1200;

function probeRoot(
  grid: Int8Array,
  w: number,
  h: number,
  rowClues: number[][],
  colClues: number[][],
): PropStatus {
  let probed = 0;
  for (let idx = 0; idx < grid.length && probed < PROBE_MAX_CELLS; idx++) {
    if (grid[idx] !== UNKNOWN) continue;
    if (!budgetLeft()) return 'stuck';
    probed++;
    nodesUsed++;
    nodesThisPuzzle++;
    const r = Math.floor(idx / w);
    const c = idx % w;
    const t1 = grid.slice();
    t1[idx] = FILLED;
    const s1 = propagate(t1, w, h, rowClues, colClues, [r], [c]);
    if (s1 === 'solved') {
      grid.set(t1);
      return 'solved';
    }
    if (s1 === 'contradiction') {
      grid[idx] = EMPTY;
      const s = propagate(grid, w, h, rowClues, colClues, [r], [c]);
      if (s === 'solved') return 'solved';
      if (s === 'contradiction') return 'contradiction';
      continue;
    }
    if (!budgetLeft()) return 'stuck';
    nodesUsed++;
    nodesThisPuzzle++;
    const t2 = grid.slice();
    t2[idx] = EMPTY;
    const s2 = propagate(t2, w, h, rowClues, colClues, [r], [c]);
    if (s2 === 'solved') {
      grid.set(t2);
      return 'solved';
    }
    if (s2 === 'contradiction') {
      grid[idx] = FILLED;
      const s = propagate(grid, w, h, rowClues, colClues, [r], [c]);
      if (s === 'solved') return 'solved';
      if (s === 'contradiction') return 'contradiction';
      continue;
    }
  }
  return 'stuck';
}

// ---------------------------------------------------------------------------
// Depth-first search
// ---------------------------------------------------------------------------

type Branch =
  | { mode: 'placements'; isRow: boolean; index: number; placements: Int8Array[] }
  | { mode: 'cell'; index: number };

function pickBranch(
  grid: Int8Array,
  w: number,
  h: number,
  rowClues: number[][],
  colClues: number[][],
): Branch | null {
  let bestCount = Infinity;
  let bestIsRow = true;
  let bestIndex = -1;
  const rowCells = new Int8Array(w);
  const colCells = new Int8Array(h);

  for (let r = 0; r < h; r++) {
    let hasUnknown = false;
    for (let c = 0; c < w; c++) {
      rowCells[c] = grid[r * w + c] as number;
      if (grid[r * w + c] === UNKNOWN) hasUnknown = true;
    }
    if (!hasUnknown) continue;
    const res = solveLine(rowClues[r] as number[], rowCells);
    if (!res.ok) return null;
    if (res.placements > 1 && res.placements < bestCount) {
      bestCount = res.placements;
      bestIsRow = true;
      bestIndex = r;
    }
  }
  for (let c = 0; c < w; c++) {
    let hasUnknown = false;
    for (let r = 0; r < h; r++) {
      colCells[r] = grid[r * w + c] as number;
      if (grid[r * w + c] === UNKNOWN) hasUnknown = true;
    }
    if (!hasUnknown) continue;
    const res = solveLine(colClues[c] as number[], colCells);
    if (!res.ok) return null;
    if (res.placements > 1 && res.placements < bestCount) {
      bestCount = res.placements;
      bestIsRow = false;
      bestIndex = c;
    }
  }
  if (bestIndex < 0) return null;

  if (bestCount <= 256) {
    const clue = bestIsRow
      ? (rowClues[bestIndex] as number[])
      : (colClues[bestIndex] as number[]);
    const known = bestIsRow ? rowCells : colCells;
    // Re-extract the chosen line's current cells (rowCells/colCells hold the
    // last line scanned, so rebuild them for the chosen line).
    if (bestIsRow) {
      for (let c = 0; c < w; c++) (known as Int8Array)[c] = grid[bestIndex * w + c] as number;
    } else {
      for (let r = 0; r < h; r++) (known as Int8Array)[r] = grid[r * w + bestIndex] as number;
    }
    const placements = enumeratePlacements(clue, known as Int8Array, 257);
    if (placements.length > 0 && placements.length <= 256) {
      return { mode: 'placements', isRow: bestIsRow, index: bestIndex, placements };
    }
  }
  // Fallback: branch on the first unknown cell of the chosen line.
  if (bestIsRow) {
    for (let c = 0; c < w; c++) {
      if (grid[bestIndex * w + c] === UNKNOWN)
        return { mode: 'cell', index: bestIndex * w + c };
    }
  } else {
    for (let r = 0; r < h; r++) {
      if (grid[r * w + bestIndex] === UNKNOWN)
        return { mode: 'cell', index: r * w + bestIndex };
    }
  }
  return null;
}

function applyPlacement(
  grid: Int8Array,
  branch: { isRow: boolean; index: number },
  placement: Int8Array,
  w: number,
): void {
  if (branch.isRow) {
    for (let c = 0; c < placement.length; c++) grid[branch.index * w + c] = placement[c] as number;
  } else {
    for (let r = 0; r < placement.length; r++) grid[r * w + branch.index] = placement[r] as number;
  }
}

function search(
  grid: Int8Array,
  w: number,
  h: number,
  rowClues: number[][],
  colClues: number[][],
  depth: number,
  dirtyRows: number[],
  dirtyCols: number[],
): boolean {
  if (!budgetLeft()) return false;
  nodesUsed++;
  nodesThisPuzzle++;
  // The grid is already at a fixed point except for the lines the caller
  // changed, so propagate only those (empty lists at the root: already fixed).
  const st = propagate(grid, w, h, rowClues, colClues, dirtyRows, dirtyCols);
  if (st === 'contradiction') return false;
  if (st === 'solved') return true;
  if (depth >= MAX_DEPTH) return false;
  if (!budgetLeft()) return false;
  const branch = pickBranch(grid, w, h, rowClues, colClues);
  if (branch === null) return false;
  if (branch.mode === 'placements') {
    // Lines that change: the branch line itself, plus every perpendicular
    // line through a cell of it that was still unknown (those cells change).
    const dRows: number[] = [];
    const dCols: number[] = [];
    if (branch.isRow) {
      dRows.push(branch.index);
      for (let c = 0; c < w; c++) if (grid[branch.index * w + c] === UNKNOWN) dCols.push(c);
    } else {
      dCols.push(branch.index);
      for (let r = 0; r < h; r++) if (grid[r * w + branch.index] === UNKNOWN) dRows.push(r);
    }
    for (const p of branch.placements) {
      if (!budgetLeft()) return false;
      const g = grid.slice();
      applyPlacement(g, branch, p, w);
      if (search(g, w, h, rowClues, colClues, depth + 1, dRows, dCols)) {
        grid.set(g);
        return true;
      }
    }
    return false;
  }
  const br = Math.floor(branch.index / w);
  const bc = branch.index % w;
  for (const v of [FILLED, EMPTY]) {
    if (!budgetLeft()) return false;
    const g = grid.slice();
    g[branch.index] = v;
    if (search(g, w, h, rowClues, colClues, depth + 1, [br], [bc])) {
      grid.set(g);
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Per-puzzle driver and main loop
// ---------------------------------------------------------------------------

function countUnknown(grid: Int8Array): number {
  let n = 0;
  for (const v of grid) if (v === UNKNOWN) n++;
  return n;
}

function solvePuzzle(puzzle: Puzzle): Int8Array {
  const { w, h, rowClues, colClues } = puzzle;
  const cells = w * h;
  nodeCapPuzzle = cells <= 900 ? 20000 : cells <= 2500 ? 60000 : 200000;
  workCapPuzzle = cells <= 900 ? 50000000 : cells <= 2500 ? 100000000 : 150000000;
  nodesThisPuzzle = 0;
  workThisPuzzle = 0;
  const grid = new Int8Array(cells);
  // Propagate once even if the search budget is already spent, so the grid we
  // write is at least the line-solved partial answer instead of all empty.
  const st = propagate(grid, w, h, rowClues, colClues);
  if (st === 'solved') return grid;
  if (st === 'contradiction') return grid;
  // Probe single cells before paying for full backtracking, and repeat to a
  // fixed point: probing often settles cells propagation alone cannot, which
  // shrinks the search tree. Stop when a pass fixes nothing new.
  if (budgetLeft()) {
    for (let pass = 0; pass < 10; pass++) {
      const before = countUnknown(grid);
      const ps = probeRoot(grid, w, h, rowClues, colClues);
      if (ps === 'solved') return grid;
      if (ps === 'contradiction') return grid;
      if (countUnknown(grid) === before) break;
      if (!budgetLeft()) break;
    }
  }
  if (budgetLeft()) search(grid, w, h, rowClues, colClues, 0, [], []);
  return grid;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const grid = solvePuzzle(puzzle);
  const lines: string[] = [];
  for (let r = 0; r < puzzle.h; r++) {
    let s = '';
    for (let c = 0; c < puzzle.w; c++) {
      s += grid[r * puzzle.w + c] === FILLED ? '#' : '.';
    }
    lines.push(s);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), lines.join('\n') + '\n');
}
