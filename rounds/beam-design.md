# Pareto beam search — design notes (Round 12, angle 2)

Bro's design note (2026-12-05 20:20 WIB): Pareto retention on
(equity, worst-DD) must be GROUPED per holdings + pending-order bucket
(or per-asset/split quotas), never one global frontier across
positions — a state positioned for a t+1 jump in one asset must not be
pruned by an unrelated position in another asset.

## State (per step t)
- qty[14] exact BigInt quantities, BTC balance (pico)
- pending orders (decided at t, fill at open of t+1): asset, side, qty
- running peak equity, worst drawdown pair so far -> worstDD (ppm)

## Expansion (per step)
- hold
- per asset: buy pct in {20,25,...,100} of BTC balance; sell pct in
  {20,25,...,100} of held qty
- dual-asset same-step combos (curated subset): buy A + buy B (split),
  sell A + buy B, sell A + sell B
- fills at next step open; fee 10 bps of notional (engine constants)

## Retention (the Bro rule)
- Bucket key = (holdings signature: which assets held, coarse size
  band) + (pending-order signature: asset+side set)
- WITHIN a bucket: keep the Pareto frontier on (equity, worstDD)
- ACROSS buckets: guaranteed minimum slots per bucket + share of the
  total beam width, so no single bucket floods the beam
- Beam width sized to the VM (heavy work serialized via heavy.sh)

## Validation gate (before any real run)
- Force the beam down the incumbent's exact path -> must reproduce
  score 1.429517790255 to the pico
- Spot-check beam-produced schedules through fastEval AND kit
  grade-local; any divergence = stop, do not trust the beam
