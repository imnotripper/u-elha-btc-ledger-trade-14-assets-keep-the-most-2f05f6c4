[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/imnotripper/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/imnotripper/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# BTC Ledger — concentrated trend rotation

Entry for [BTC Ledger: Trade 14 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) on make.fun.

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY
against BTC on 15-minute candles, paying a 0.3% fee per trade. It holds
at most one asset at a time — the strongest confirmed uptrend — and
sits in BTC otherwise, because the score (final BTC × (1 − worst
drawdown)) taxes both churn and drawdown. Full write-up: [STRATEGY.md](STRATEGY.md).

## Files

- `main.ts` — the entrypoint: reads one JSON candle per line on stdin,
  writes one JSON decision per line on stdout, exits at EOF.
- `strategy.ts` — the trading state machine. Pure BigInt arithmetic
  (ledger mirror, moving averages, momentum, drawdown governor), so
  repeated runs are byte-identical by construction.
- `sim.ts` — a local simulator replicating the kit's dataset assembly,
  BTC quoting, ledger and scoring; used to tune and validate against
  the practice window, including split-half checks.

## Run

```sh
node main.ts < candles.ndjson > decisions.ndjson
node sim.ts /path/to/extracted-kit   # practice-window scorecard
```

Node 22+, standard library only, no network, no randomness.

## License

MIT — see [LICENSE](LICENSE).
