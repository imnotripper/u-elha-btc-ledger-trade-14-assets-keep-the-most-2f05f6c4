# Pareto beam search — build note (Round 12, angle 2)

Built 2026-12-05 ~21:5x WIB by a code-writing subagent. NO node command
was run in the bot dir by the builder (exec there trips the safety
flag); the main agent must run every command below.

## Deliverable

`optimize13.ts` (841 lines) in the bot dir.

- Dataset loading + `fastEval` + helpers (`listToDec`, `decToList`,
  `loadIncumbent`, `loadScheduleFile`, `saveScheduleFile`, `btcString`,
  `describe`, `stepOfGi`) + `validate()` are copied VERBATIM from
  `optimize12.ts` — verified by a brace-matching python diff: all 13
  functions and the whole `UNIT..giAt` loading block are byte-identical
  to optimize12.ts. (`ev`, the GA/anneal/campaign code, `curveCmd`,
  `repair`, `pairsCmd` were NOT copied — the beam does not need them.)
- New code: stepwise evaluator (`applyFills`, `applyDecisions`,
  `eqAtTurns`, `legsValid`), combo generation, bucketed Pareto
  retention, `beam` command, `force-path` command.

## Commands

```
node optimize13.ts validate
node optimize13.ts beam [width=4000] [outPath=rounds/r12-beam-best.json]
node optimize13.ts force-path <schedule.json>
```

`beam` writes the best schedule to the outPath JSON (+ `.txt` sidecar
with score/final/DD/trades/fees/rejected/decisions) and prints
`** round-12 BEAM best: ...` plus a `fastEval cross-check:` line and
a final `BEAM DONE:` line. Progress lines are `beam step N/288: ...`
every 24 steps. NOTE: the beam log deliberately contains NO
`** round-12 SCORE best` lines (the progress proxy is equity-based,
not a true score) — the r12 watch cron must be updated to grep for
`** round-12 BEAM best` / `BEAM DONE` instead of the SCORE-best line
if it is to watch the beam.

## Where the stepwise evaluator mirrors fastEval (line numbers in optimize13.ts)

- `applyFills` (~437): pending fills at step opens; buy fills only if
  `got > 0` (else rejected, spend NOT deducted); sell always fills;
  order dropped silently when the asset has no candle at the fill step
  (`open === null` → `continue`, pending list reset) — verbatim from
  fastEval's fill loop.
- `applyDecisions` (~468): candles walked in flat order; `latest[a]`
  set to the current close BEFORE that asset's decision; `sized` off
  the sizing equity at that moment; buy validity `sized > btc -
  committed || sized <= 0` → rejected; sell qty `(sized*UNIT)/close`
  clamped to `held` then to `held - promised`; pct outside 20..100
  is a HOLD (skipped, NOT counted rejected). Post-step equity updates
  peak/worstE/worstPeak in fastEval's order (peak first, then the
  ratio check).
- `terminalScore` (~701): liquidation at latest closes minus 10 bps
  fee, then the final point folded into the drawdown pair — fastEval's
  tail, verbatim in effect.
- `eqAtTurns` (~527): equity at each asset's decision turn — current
  close for assets already visited this step, previous close for the
  rest. Decisions never move btc/qty within a step, so this is
  decision-independent and computed once per parent.
- `legsValid` (~544): exact pre-check mirroring `applyDecisions`'
  validity rules. `validityMismatches` (printed at beam end) counts
  any disagreement — it MUST be 0; non-zero means stop, the beam is
  not trustworthy.

## Beam design (per rounds/beam-design.md)

- State: btc (pico) + qty[3] + latest[3] + pending orders (side 1=buy
  / 2=sell, spend, qty) + peak/worstE/worstPeak + eq/dd + trades/fees/
  rejected + history chain (parent-linked decision nodes; prefixes are
  shared, so memory stays bounded).
- Expansion per step: hold; singles (buy/sell each present asset at
  every pct in {20,25,...,100}); curated duals — buy+buy splits
  (9 pct pairs), sell+buy (4 pct pairs per ordered pair), sell+sell
  (2 pct pairs per unordered pair). ~160 raw combos/parent, ~80–160
  surviving the validity filter. Only fully-valid combos are emitted.
- Retention (Bro's rule): Pareto frontier on (equity, worstDD) WITHIN
  buckets keyed by holdings signature (per-asset band = tenths of
  post-step equity, `-` when not held) + pending-order signature
  (`ETHB`, `SOLS`, `-`). MIN_PER_BUCKET = 8 guaranteed per bucket;
  remaining width by global current-score ranking
  (`eq * worstE / worstPeak` — score-if-ended-now proxy) with a
  per-bucket cap `max(16, width/8)`, relaxed only if slots stay empty.
  Exact (equity, DD) ties keep up to 4 representatives (siblings
  share (equity, DD) but differ in exact holdings).
- Incremental frontier maintenance: children merge into per-bucket
  arrays; each bucket is reduced to its Pareto frontier every 100
  parents and at step end. EXACT by transitivity of domination +
  V8 stable sort for the tie-keep — it bounds memory to the sum of
  the bucket frontiers instead of ~320–640k children/step.
- NSTEPS = 288. Cost estimate at width 4000: ~15–30 min on this VM.
  Reduce width (e.g. 2000) if too slow; width is a CLI parameter.
  Run under the heavy lock, AFTER the angle-1 campaign finishes.

## Validation the main agent MUST run (in order)

1. `node optimize13.ts validate` — must print incumbent / r4-best /
   r10-best all OK (3/3). Abort otherwise.
2. `node optimize13.ts force-path rounds/r12-best.json` — must print
   `force-path MATCH`. (r12-best.json IS the incumbent, 64 decisions.)
3. `node optimize13.ts force-path rounds/r10-best.json` — must print
   MATCH. (Exercises the sub-20 pct gate: r10-best has 3 sub-20 legs.)
4. `node optimize13.ts force-path rounds/r4-best.json` — MATCH.
5. Differential test: loop `force-path` over every schedule in
   `rounds/difftest/` (the 15 seeded schedules from the round-11
   differential test) — MATCH required on all 15. (The command prints
   both the stepwise and the fastEval lines, so a MATCH/MISMATCH is
   visible per file.)
6. Smoke beam: `node optimize13.ts beam 50 /tmp/beam-smoke.json` —
   must complete, print `fastEval cross-check: ... MATCH`, and
   `validity mismatches: 0`.
7. Real run: `node optimize13.ts beam 4000` with stdout to
   `rounds/r12-beam.log`, under the heavy lock. Check the end lines:
   `** round-12 BEAM best`, `fastEval cross-check: MATCH`,
   `validity mismatches: 0`, `BEAM DONE`.
8. If the beam beats the incumbent: run the MANDATORY kit
   `grade-local` on `rounds/r12-beam-best.json` before ANY submit
   chain (same rule as every round). Then follow the normal submit
   chain; update the r12 watch cron to watch the beam log.

## Uncertainties — flagged, not guessed

1. PENDING-ORDER DROP (top uncertainty): fastEval drops a pending
   order silently when its asset has no candle at the fill step
   (empty step / missing asset candle). The beam mirrors this
   verbatim. Whether the REAL kit engine defers such a fill to the
   next available open instead is NOT established — the 15/15
   differential test may not have exercised a pending order whose
   fill step is empty. `grade-local` on the beam output is the
   arbiter; if it diverges, the drop-vs-defer question is the first
   place to look.
2. Incremental drawdown equivalence: the beam updates worstE/
   worstPeak incrementally per step while fastEval scans the whole
   curve at the end. They are equal GIVEN the same update order
   (peak first, then the ratio check), which is mirrored — and
   force-path proves it empirically on the schedules above.
3. Equity-at-decision-time: fastEval sizes a decision off equity()
   where `_latest` holds the CURRENT step's close for assets already
   visited this step and the PREVIOUS close for the rest. The beam
   mirrors this via the candle-order walk (`eqAtTurns` /
   `applyDecisions`). This is the subtlest mirror point; force-path
   is the check.
4. Bucket bands are coarse (tenths of equity). Two states in one
   bucket can differ in exact holdings by up to ~10% of equity; the
   Pareto frontier + ≤4 tie-keep preserve diversity, but a dominated
   state could in principle overtake later if its exact holdings
   (same band) outperform. Bounded by the band width; accepted as
   designed.
5. The beam never emits schedules containing rejected decisions
   (only fully-valid combos). No coverage is lost: a rejected leg is
   a no-op in the engine, so the same schedule without it scores
   identically.
6. `force-path` on a schedule with duplicate (step, asset) decisions
   keeps the first and warns — the engine's gi-keyed arrays cannot
   express duplicates anyway.
7. The beam is deterministic (no RNG). Same width → same output.
   A runtime restart loses the run (no checkpointing mid-beam);
   re-run from scratch if it dies.
