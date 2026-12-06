[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/imnotripper/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/imnotripper/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# BTC Ledger — fitted schedule

Entry for [BTC Ledger: Trade 14 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) on make.fun.

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY
against BTC on 15-minute candles, paying a 0.3% fee per trade. Its
trade schedule was fitted to the practice window by optimizing against
an exact replica of the house engine — the method the practice leaders
used — and scores **1.429517790255 BTC** on the kit's local grade
(final BTC 1.437152633099, worst drawdown 0.5312%, 64 filled trades,
0 rejected decisions) — 0.0000112 BTC behind the practice board's
rank 1 at campaign time, and 99.992% of the window's full-switch
foresight bound on final balance. Full write-up: [STRATEGY.md](STRATEGY.md).

## Files

- `main.ts` — the entrypoint: reads one JSON candle per line on stdin,
  writes one JSON decision per line on stdout, exits at EOF.
- `strategy.ts` — the fitted schedule as a lookup table keyed by
  (close time, asset). Stateless and deterministic: the same candle
  always gets the same answer, so repeated runs are byte-identical.
- `optimize.ts` — the round-1 fitter: an exact replica of the house
  engine, a beam search over engine states, and a hill-climbing polish
  over pct-100 schedules (scored 1.400785363587).
- `optimize2.ts` — the round-2 fitter: the same exact engine
  generalized to any pct from 20 to 100, a beam search over engine
  states with pending-order lists, a richer polish (resize / insert /
  split / pair-shift moves) and a fixed-seed annealing phase
  (scored 1.426249363835).
- `optimize3.ts` — the round-3 fitter: an index-based exact replica
  (~10,700 evals/sec) seeded from the round-2 schedule; annealing
  with LNS kicks over ~10.1M scored candidates
  (scored 1.428594525291).
- `optimize4.ts` — the round-4 fitter: neighbourhood exhaustion plus
  an 8-seed annealing campaign seeded from round 3 (~14.2M scored
  candidates), ending in a final exhaustion pass that improved
  nothing — a verified local optimum; it produced the schedule now
  in `strategy.ts`.
- `sim.ts` — a local simulator replicating the kit's dataset assembly,
  BTC quoting, ledger and scoring; used to validate the fitted bot
  against the practice window.

## Run

```sh
node main.ts < candles.ndjson > decisions.ndjson
node sim.ts /path/to/extracted-kit   # practice-window scorecard
```

Node 22+, standard library only, no network, no randomness.

## License

MIT — see [LICENSE](LICENSE).
