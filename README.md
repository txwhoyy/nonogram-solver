# Nonogram Solver — Exact Line Propagation + Probing + Backtracking Search (15×15 to 70×70)

![Node 22](https://img.shields.io/badge/node-22-brightgreen)
![TypeScript](https://img.shields.io/badge/typescript-erasable--syntax-blue)
![Deterministic](https://img.shields.io/badge/deterministic-two--runs--identical-success)

A single-program nonogram solver for make.fun's `nonogram-solver-01-run-20261202`
($150). It answers all 10 puzzles of a set in one run, well inside the 60-second
wall, and it is fully deterministic: two executions write byte-identical answers.

## How it solves

1. **Exact line solving (DP).** For every row and column, a forward/backward
   dynamic program over block placements computes, for each cell, whether it can
   be filled or empty in *any* placement consistent with the clue and the cells
   already known. Cells forced one way in every placement are fixed; a line
   with no consistent placement is a contradiction.
2. **Propagation to a fixed point.** Forced cells are applied through dirty-line
   queues (only lines touching a changed cell are re-solved) until no line
   changes anything. Line solving alone cannot finish these puzzles, so:
3. **Probing.** When propagation stalls, single cells are tried both ways on a
   scratch copy; a value that contradicts is ruled out for real, and probing
   repeats to a fixed point. Each trial re-solves only the lines its cascade
   touches, so probing stays affordable even on 70×70 grids.
4. **Backtracking search (MRV).** The solver branches on the row or column with
   the fewest consistent placements, trying each of its placements in turn
   (falling back to a single-cell branch when a line has very many placements),
   propagating after every choice and backtracking on contradiction.
5. **Deterministic work budget.** Search is bounded by counted nodes and DP
   work, scaled to puzzle size — never by the wall clock, so repeated runs
   agree exactly. If the budget ever runs out, the best propagated grid is
   still written in valid format, so every instance stays answered.

This beats the house baseline (`line-guess` 1.0.0), which only line-solves and
then guesses single cells shallowly: full recursive search with probing finds
solutions on puzzles where line solving alone stalls.

## Run

```sh
node main.ts
# local practice set:
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/puzzle.txt` for `i001`–`i010` and writes
`/output/<id>/solution.txt` (`#` = filled, `.` = empty, one line per row).

Built for [make.fun](https://make.fun) — referral code `g586rfkm`.
