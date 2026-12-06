# optimize14.ts — build note (round 13: A*-guided Pareto beam)

Written 2026-12-06 by the builder subagent (write/edit tools only —
nothing was executed; the main agent validates and runs everything).
`optimize14.ts` is `optimize13.ts` plus the three round-13 changes.
`optimize13.ts` and `strategy.ts` were not modified.

## ⚠️ Premise correction (flagged plainly)

The task said optimize13.ts "inherits the DP-exact seed code" from
optimize12.ts. **It does not.** optimize13.ts contains no DP code at
all — the round-12 build deliberately copied only dataset loading,
fastEval, helpers and validate() from optimize12.ts (its own build
note, `rounds/beam-build-note.md`, says so, and a full read of
optimize13.ts confirms it). The codebase's only DP is `dpSeed` in
optimize12.ts, whose campaign seed list names `dpSeed(rnd, 0, 1)` the
"dp-exact" seed. optimize14.ts therefore ports `dpSeed` **verbatim**
from optimize12.ts (with its helpers `mulberry32` and `openF`), and
builds the foresight table from it as described below. If the main
agent expected the DP to already exist in optimize13.ts, that
expectation is the thing to correct — the port is faithful, but it is
a port.

## Change 1 — DP foresight table V[t][x]

**Where it comes from: a backward DP, not a refactor of the forward
pass.** `dpSeed` is a forward pass in float log space: it keeps one
best value per (fill time, position) and backtracks a single optimal
path. It cannot directly yield V[t][x] — the value of being in
position x at step t — because its forward values are "best final
from the start given you end up here", not "best final from here".
So `buildDpTable()` implements the equivalent **backward DP** over
dpSeed's own transition model, in exact fixed-point bigint
arithmetic:

- Fill times f = 0..NSTEPS−1 are the opens of steps 0..NSTEPS−1
  (dpSeed's indexing). A position is cash, or a single asset entered
  at open f and marked at open f — dpSeed's state semantics exactly.
- Transitions f → f+1: cash stays cash; cash enters asset a at open
  f+1 (× fee 0.997, marked at the entry open); holding a grows by
  open(f+1)/open(f) and either stays in a or exits to cash (× fee).
  There is **no direct asset→asset transition** (a switch passes
  through cash over two fill times) — exactly as in dpSeed, whose
  from≥1&&to≥1 "direct switch" emission branch is unreachable dead
  code in the DP itself.
- Base (f = NSTEPS−1): cash = UNIT; holding a liquidates at the last
  close × fee (dpSeed's terminal rule).
- `dpV[t][x]`, x = 0 cash / 1..3 = ASSETS[x−1], is pico of final BTC
  per UNIT pico marked at open of step t in position x.
  V[t][cash] = dpV[t][0]. The table is built once at module load.

**The sanity identity, and how it is encoded.** The prescribed check
is V[0][cash] == 1.437271942784 "to the pico, as the DP seed's
final". Provenance matters here: 1.437271942784 is the **fastEval
final of the dp-seed schedule** (round-8 campaign: "Best final = the
DP seed itself, 1.437271942784"; round-11 FINAL tracker repeats it).
It is an *engine* number. The DP model is multiplicative and ignores
the engine's flooring (sell sizing can leave dust, buys floor
twice), so the model's optimum — which is what the table computes —
is expected to differ from the seed schedule's engine final by a
small pico delta. Forcing the table to equal 1437271942784n exactly
would mean falsifying the table. validate() therefore prints **two**
lines:

1. `dp seed (dpSeed noise=0, feeMult=1): final=...` — fastEval of
   the ported dpSeed's schedule. This is the pico-exact identity:
   it must read `final=1.437271942784` and print "dp seed OK". If it
   mismatches, the port is wrong — distrust everything DP.
2. `V[0][cash] (backward DP table): ... target=1.437271942784
   delta=<n> pico` — the table's own value with its signed delta.
   A small delta is the expected model-vs-engine gap; a large one
   would signal a structural error in buildDpTable.

Neither line gates validate()'s return value, which stays the
original three fastEval checks (incumbent / r4-best / r10-best) —
deliberate: beam() aborts on a false return, and a pico-level model
delta must not kill the run. The forward DP seed behavior is
untouched (dpSeed is verbatim; nothing else called it before).

## Change 2 — projected ranking

```
projectedFinal(state, t) = btc × V[t][cash]
                         + Σ_a value(qty_a, latest_a) × V[t][a]
```
all in pico (value() = qty × latest / UNIT; the V entries are
per-UNIT multipliers). Each post-step BeamState caches it as
`state.proj`, computed in applyDecisions (the only place states are
born; applyFills intermediates carry a stale proj that is never
read). The two ranking sites that used raw equity now use it:

- `paretoFrontier`: frontier on (projectedFinal, worstDD) within
  each bucket — same algorithm, same exact-tie keep (≤4), only the
  value axis changed from `eq` to `proj`.
- `projectedScore(st) = proj × worstE / worstPeak` replaces
  `currentScore` (which was `eq × worstE / worstPeak`) in
  selectFromFrontiers (MIN_PER_BUCKET pass + global fill) and in
  the beam's progress line ("best projected-score proxy").

Everything else about retention is **unchanged**: buckets keyed by
holdings signature (bands still computed from raw post-step equity
`st.eq` — the task changed the frontier/ranking equity input, not
the bucketing) + pending-order signature, MIN_PER_BUCKET = 8,
per-bucket cap max(16, width/8) relaxed only if slots stay empty,
incremental frontier maintenance every 100 parents.

**Pending-order approximation (required disclosure):**
projectedFinal values the state's holdings **as marked**. A pending
buy's spend still sits in `btc` and is projected at the cash
multiplier; a pending sell's quantity still sits in `qty` and is
projected at the asset multiplier. The fill at step t+1's open —
its price move and its fee — is **not** projected. Two states that
differ only in pending orders therefore get projections that ignore
the pending fills' economics (their bucket keys still differ, so
they never compete inside one bucket; the approximation only
affects cross-bucket ranking via projectedScore).

## Change 3 — incumbent seeding

`replayIncumbentStates()` loads the incumbent exactly as validate()
does (`loadIncumbent()` from strategy.ts's table) and replays it
through applyFills/applyDecisions, returning the post-step state
for every step (leg selection per (step, asset) mirrors force-path:
first decision wins, no-candle decisions skipped — and now
**counted**: beam() prints a WARNING if any decision was skipped,
because then the protected trajectory is not exactly the
incumbent). In beam(), at each step s the replayed state is flagged
`prot = true` and injected into the buckets **before** the final
filterBuckets()/selection of that step. Protection mechanics:

- `paretoFrontier` partitions protected states out before sorting:
  they are always kept and exempt from domination; domination is
  computed among unprotected states only.
- `selectFromFrontiers` takes protected states **first**: never
  dropped, exempt from the per-bucket cap, but they do consume
  total width — so under width pressure a protected state displaces
  the weakest unprotected states (the task's "displaces the weakest
  unprotected state in that bucket" is realized globally: protected
  states are taken before every other pass, so the states that lose
  their slots are the globally weakest unprotected ones; inside the
  protected state's own bucket the same effect holds because the
  bucket's unprotected states compete for what width remains).
- Children expanded from a protected state are ordinary
  unprotected states (`prot: false` is set in applyDecisions) —
  only the replayed trajectory itself is protected.
- The protected terminal state sits in the final frontier and is a
  candidate for the beam best like any other. By construction the
  beam's best is therefore **never below the incumbent's
  1.429517790255** (force-path on the incumbent already proves the
  stepwise evaluator reproduces it to the pico). If the run's best
  equals the incumbent exactly, no branch off the ridge improved it.

## What is unchanged (verified against optimize13.ts)

Dataset loading, fastEval (incl. the pct 20..100 HOLD gate),
helpers, the stepwise evaluator (applyFills / applyDecisions /
terminalScore semantics — the only edits inside applyDecisions are
computing `proj` and setting `prot: false`), expansion combos
(~160/parent, pct grid 20..100 step 5, curated duals), bucket keys,
MIN_PER_BUCKET, CLI shape (`validate` / `beam [width] [outPath]` /
`force-path <file>`), output formats ("fastEval cross-check",
"BEAM DONE", sidecar .txt). Beam prints renamed as prescribed:
"** round-13 BEAM best", default outPath
`rounds/r13-beam-best.json`, progress label "best projected-score
proxy".

## Flagged uncertainties — read before running

1. **The V[0][cash] delta is unknown until validate runs.** The
   reasoning above says it should be small (the DP seed schedule is
   near the model optimum; the gap is engine flooring/dust). If it
   comes out large (say > 0.001 BTC), buildDpTable likely has a
   structural bug — do not run the beam until it's understood. If
   the *dp-seed line itself* mismatches, the dpSeed port is wrong.
2. **Missing-open fallbacks extend the model where dpSeed is
   undefined.** Where an asset has no candle at a fill time, dpSeed
   makes the position unreachable (−Infinity); the table instead
   carries the multiplier forward unchanged (and at the last fill
   time falls back to afterFee(UNIT)). I could not verify whether
   the dataset even has missing opens (no execution allowed). If it
   has none, the fallbacks never trigger and the table is exactly
   dpSeed's model.
3. **Marking-basis skew.** The DP values positions marked at
   **opens** (fill times); beam states are marked at **closes**
   (latest[]). projectedFinal applies V[t] — indexed by the state's
   own step t, per the prescribed formula — to close-marked values.
   That is a one-step / marking-basis approximation inherent to the
   prescribed design, not an implementation choice.
4. **Forward float DP vs backward fixed-point DP.** They optimize
   the same model, but float rounding can make near-tie argmax
   choices differ; the table does not depend on the forward path
   (only the printed seed check does).
5. **dpSeed's emission can silently drop a transition** whose asset
   has no candle at the decision step (giAt < 0) — verbatim
   behavior, kept. If that ever fired historically, the "dp-exact"
   schedule is not exactly the DP's optimal path; the validate
   dp-seed line will expose it (its final would differ from
   1.437271942784).
6. **Width accounting with protection.** Protected states are
   taken before the MIN_PER_BUCKET pass and count toward width;
   with many buckets the MIN pass could already push the total
   slightly past width in round 12's design, and protection does
   not change that behavior class. With one protected state per
   step this is a ≤1-state effect.
7. **Performance.** projectedFinal is O(3) bigint ops per state
   creation — negligible next to expansion. dpV construction is
   288×4 bigint ops at load. Beam runtime/memory should match
   round 12's profile.

## Validation commands for the main agent

```
node optimize14.ts validate
# expect: incumbent OK, r4-best OK, r10-best OK (the original 3/3),
# plus the two DP lines — read the dp-seed line (must be OK) and
# the V[0][cash] delta (expect small; investigate if large).

node optimize14.ts force-path rounds/r12-best.json     # MATCH
node optimize14.ts force-path rounds/r10-best.json      # MATCH
node optimize14.ts force-path rounds/r4-best.json       # MATCH
# + all 15 rounds/difftest/*.json schedules — evaluator unchanged,
# every one must still MATCH.

node optimize14.ts beam 50 /tmp/beam14-smoke.json
# expect: cross-check MATCH, validity mismatches 0, and — by
# construction — best >= incumbent 1.429517790255 (the protected
# terminal state is in the final frontier).

node optimize14.ts beam 4000        # -> rounds/r13-beam-best.json
# run under the heavy lock, log to rounds/r13-beam.log.
# If the best beats 1.429517790255: MANDATORY kit grade-local
# before any strategy.ts rewrite / submit chain (round-10 lesson).
```

## Deliverables

- `optimize14.ts` (new, ~1,175 lines) — optimize13.ts verbatim
  except: the round-13 header, the DP section (ported dpSeed +
  buildDpTable + projectedFinal), validate()'s two printed DP
  lines, BeamState's `proj`/`prot` fields, projectedScore replacing
  currentScore, the protected-aware paretoFrontier /
  selectFromFrontiers, replayIncumbentStates + the beam-loop
  injection, and the round-13 print/CLI strings.
- `rounds/beam14-build-note.md` (this file).
- Untouched: `optimize13.ts`, `strategy.ts`, every rounds/*.json.

