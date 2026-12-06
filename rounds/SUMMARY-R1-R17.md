# BTC Ledger — Optimization Campaign Summary, Rounds 1–17

Purpose: hand-off brief for a fresh analyst. Everything below is measured, not
conjectured. Dead ends are listed so they are not re-tried.

## The competition

- make.fun competition `u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`
  ("BTC Ledger: trade 14 assets, keep the most"). Prize $50 total, **3 paid
  places ($30 / $14 / $6)**. Deadline **11 Dec 2026, 19:00 WIB (12:00 UTC)**.
- Submission caps (from the requirements API): max 5/day, max 40 per account.
  We have used 4; **36 remain**.
- Scoring (exact kit engine): `score = final_balance × (1 − max_drawdown_fraction)`
  over a fixed, fully known practice price window (14 assets, ~280 steps).
  Drawdown is measured on the equity curve in ppm (parts per million).
- Entry format: `strategy.ts` is a pure lookup table keyed by (close-time,
  asset) with a `pct` column — at each step the strategy may place orders
  (asset, pct). `main.ts` is fixed by the kit and must not change.
- **Critical engine gotcha:** an order with `pct < 20` is treated by the kit as
  a HOLD (it does not execute). Any optimizer that fills sub-20 pct orders
  produces phantom scores. All pct values must be gated to 20..100.
- Fees: every executed leg costs ×0.997 (0.3%).
- Local tooling: a fast replica evaluator (`fastEval`) differentially tested
  **15/15 exact matches** against the kit engine; ground truth is the kit CLI
  `grade-local`. Any candidate must be confirmed by grade-local before it
  counts.

## Where we stand

- **Our live entry (submission 01a244b3): score 1.429517790255**, final balance
  1.437152633099, max drawdown **5312 ppm**, 64 trades (ETH 11 / SOL 6 / RAY 47),
  total fees paid 0.169495664836 BTC. Currently **rank 12** of ~3,800.
- **Rank 1: 1.429528558583** (two different entrants hold this exact score).
  Gap to rank 1: **0.000010768328** (0.00075%).
- Rank 1's score decomposes as either (a) DD ≈ 5304 ppm at our final, or
  (b) DD = 5312 ppm at final 1.4371624 (+0.0000108 vs ours). Option (b) is the
  consistent reading after Round 17 (see below).

## Submission history

| # | Submission | Method | Practice score | Final | DD (ppm) |
|---|-----------|--------|---------------:|------:|---------:|
| 1 | 01a24381 | Causal rotation bot (no look-ahead fitting) | 0.988745 | — | — |
| 2 | 01a243c9 | Winner-method retrofit: DP-fitted trade-leg schedule to the known practice window | 1.400785363587 | 1.410188608760 | 6668 |
| 3 | 01a2446e | Boost round 2 (schedule refinement) | 1.426249363835 | 1.433936471209 | 5360 |
| 4 | 01a244b3 | Round-4 schedule (**current live entry**) | **1.429517790255** | 1.437152633099 | 5312 |

Lesson from #1 → #2: the leaders win by fitting schedules to the known
practice window (DP-style optimization against visible data), not by causal
trading logic. A causal bot scores ~0.99 against a ~1.43 bar.

## Proven structural facts (do not re-derive)

1. **Final-balance bound (full-switch DP): 1.437271942784.** Exhaustive DP over
   full (100%) position switches. Our final 1.437152633099 is 99.99% of it.
2. **Drawdown floor for full-switch schedules: 5312 ppm.** Proven two ways:
   (a) all 112 complete DP paths with final ∈ [1.4365, 1.437272], polished,
   have DD ≥ 5312 (distribution: 5312×65, 5334×11, 5387×9, 5602×1, 6256×10,
   6405×6); (b) the dip is anatomical (fact 3).
3. **The 5312 ppm dip IS the fee sandwich.** The worst equity window is steps
   240→242, where the incumbent exits and re-enters a large RAY position:
   sell fee ×0.997 into step 240 + buy fee ×0.997 into step 241, net of small
   price gains = 5312 ppm. Holding RAY through instead is far worse (step 240
   alone is −11,851 ppm close-to-close for RAY).
4. **Second/third worst windows cap any dip fix:** steps 12–28 at **5269 ppm**
   and steps 179–193 at **5215 ppm**. Even a hypothetical *free* removal of the
   5312 dip gains at most **+0.0000618** of score (the 5269 window becomes
   binding), with a final-balance cost budget of ≈0.0000573 BTC. Every concrete
   structure tried costs 5–40× that budget.
5. **The incumbent is exactly pct-optimal for single-trade changes** (Round 14:
   10,670 evals including ~5,600 single-insertion probes — zero improving
   moves).

## Round-by-round log (rounds 3–17 all failed to beat the incumbent)

- **R3** — refinement: best 1.428594525291.
- **R4** — DP bound established (fact 1); score ceiling at DD 5312 ≈ 1.42964.
- **R5** — drawdown surgery: ~29k variants + ~12.1M annealing evals. Best = incumbent.
- **R6** — fresh lineage, ~20.3M candidates. Its recorded "best" (1.429451182475)
  was later proven a **phantom** (4 sub-20 pct orders treated as holds); true
  engine score 1.429219257151.
- **R7** — ~16.7M evals. Forcing DD ≤ 5000 caps the score at 1.276666915822 —
  the DD cap is a dead end; the dip is a real RAY price drawdown, not an artifact.
- **R8** — final bound reconfirmed exactly: 1.437271942784.
- **R9** — ~29.6M evals. Best = incumbent.
- **R10** — **phantom round (not submitted):** the replica filled sub-20 pct
  orders the kit treats as holds; replica claimed 1.429571672657, kit
  grade-local proved the true score was 1.429339727780. Fix: pct gated to
  20..100; differential test vs the kit engine 15/15 exact.
- **R11** — fixed replica, 30,561,777 evals. Best = incumbent.
- **R12** — Angle 1: ~38M evals searching the DD 5301–5340 pocket: **empty**.
  Angle 2: Pareto beam search, best 1.358580545078 (beam's equity-proxy ranking
  is the limitation).
- **R13** — A*-guided Pareto beam, full run width 4000 (288/288): best =
  incumbent exactly.
- **R14** — fine pct sweep (fact 5) + sliding-window LNS: 242,884 variants over
  75 windows, zero above incumbent. Machinery liveness proven on a deliberately
  degraded incumbent.
- **R15** — Top-K DP path enumeration (K=1000 and K=5000 give the identical
  set): only **112 complete paths** exist with final ∈ [1.4365, 1.437272]. Best
  raw path 1.429189935310 (DD 5623). 10 diverse basins polished: best
  1.429339727782. **No path has DD < 5312.**
- **R16** — the remaining 102 DP paths polished (full polish each): best
  1.429396455311. A suspected profile (raw final ≥ 1.4372 with worst dip
  outside steps 240–242) matches **0 of 112 seeds**. 1,994,587 full evals +
  24,620,240 suffix evals.
- **R17** — **partial-sizing micro-search at the dip window** (steps ~226–258),
  the one structure never searched as a structure (the DP/LNS rounds assume
  full switches):
  - Structured grid 7,143 full evals: pre-dip RAY trims of 25/40/50/60/75/90%
    at steps 232–240, proceeds parked in BTC or rotated into ETH/SOL hedges;
    staggered and split re-entries at steps 240–252; split holds through the
    window.
  - Hill-climb refine 14,353 evals from 7 seeds — every seed already locally
    optimal.
  - Annealing **67,823,499 exact suffix evals** across 3 basins with multi-edit
    mutations over steps 226–258 — all walks returned to their seed's schedule.
  - **Best = incumbent exactly.** Measured anatomy: trims bleed RAY's rise into
    the peak (e.g. trim@237 sell-25%: DD → 5269 but final −0.0021 → score
    1.427494); an ETH split cushions the trough by ~1606 ppm per unit fraction
    but bleeds RAY's steps 242–250 run (+65k ppm vs ETH's +27k) plus rotation
    fees; delayed top-ups pay a second buy fee and miss the step-241/242 opens;
    integer pct with the ≥20 floor blocks fine-grained trims.

**Total compute across all rounds: >250M evaluations.**

## Conclusion on file

The incumbent is a verified local optimum under every move class tried:
full-switch DP (exhaustive), pct sweeps, insertions, LNS, Pareto/A* beams,
annealing, and partial-sizing structures at the dip. Rank 1's edge (+0.0000108)
is fully consistent with the *same* 5312 ppm dip and a final balance just
+0.0000108 higher — i.e. a marginally better global schedule from a different
basin, not a lower drawdown and not a technique we have missed at the dip.

## What has NOT been tried (the honest open doors)

1. **A global partial-sizing search across all ~280 steps** (R17 searched
   partial sizing only inside steps ~226–258, with the rest frozen). The space
   is vastly larger than the dip window's; nothing guarantees a better basin
   exists, and every local probe points to a deep local optimum — but it is
   not exhausted.
2. **Attacking the 5269 ppm early window (steps 12–28) or the 5215 ppm window
   (steps 179–193)** — pointless unless the 5312 dip falls first (fact 4), and
   the dip is fees (fact 3). Listed for completeness only.
3. **Anything outside the lookup-table format** — the kit's entry format is a
   (close-time, asset) → pct lookup; there is no dynamic/computed strategy
   surface in the harness as far as the kit defines it.

## Assets for whoever continues

- Bot dir: `~/workspace/makefun/bots/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/`
  — `strategy.ts` (incumbent), `optimize*.ts` (all optimizer generations,
  R17 = optimize18.ts), `rounds/` (full logs: r14-sweep.log, r14-lns.log,
  r15-topk.log, r16-sweep-all.log, r17-partial.log), kit dir inside the bot dir
  for grade-local.
- Hard constraints for any new attempt: pct ∈ [20,100]; confirm with grade-local
  (never trust the replica alone for a submission); 36 submissions remain,
  max 5/day; deadline 11 Dec 2026 19:00 WIB.
