# BTC Ledger — Strategy

## The game

The bot starts with 1 BTC of paper money and answers one decision per
15-minute candle for ETH, SOL and RAY, each quoted in BTC. Orders are
sized as a percentage of total holdings **E**, fill at the *next*
candle's open, and pay a 0.3% fee. At the end, open positions are sold
at their latest close (same fee). The score is

```
score = final BTC x (1 - worst drawdown of the equity curve)
```

so the objective is not raw return: a strategy that finishes +10% but
dipped 6% below its running peak on the way scores less than one that
finishes +8% and never dipped more than 1%. Two consequences shape the
whole design:

1. **Churn is taxed twice** — once by the 0.6% round-trip fee, once by
   the drawdown every losing round trip carves into the curve.
2. **Sitting in BTC is free.** Cash has no drawdown. The bot only
   accepts market risk while a confirmed trend is paying for it.

## The strategy: concentrated trend rotation

At any moment the bot is either flat in BTC or 100% in a single asset —
the strongest confirmed uptrend among ETH, SOL and RAY.

**Indicators** (per asset, on its own closes, all exact integer math —
see "Determinism" below):

- `SMA(8)` and `SMA(48)`: fast and slow simple moving averages.
- `ROC(32)`: 32-candle momentum, `close / close[-32] - 1`.

**Entry** (only while flat, on the candidate asset's own candle):

- fast average above slow average (`SMA(8) > SMA(48)`),
- the close itself above the slow average (`close > SMA(48)`) — the
  breakout confirmation: price must be trading above the regime line,
  not merely crossing averages underneath it,
- momentum positive (`ROC(32) > 0`),
- and no other asset has strictly stronger `ROC(32)` momentum.

Then buy with `pct = 100`: the full holdings rotate into that asset.

**Exit** (only on the held asset's own candle):

- *Regime break:* the held asset's `ROC(32)` turns negative — the
  trend that justified the position is over; or
- *Drawdown governor:* total holdings fall more than 3% below their
  peak since the position was opened — flatten to BTC and sit out a
  6-step cooldown before any re-entry, which then needs the full fresh
  entry confirmation above.

On a regime change the bot sells with `pct = 100` and returns to BTC
until another asset qualifies.

**Why 100% sizing:** fees are proportional (0.3% of the traded value),
so position size does not change fee efficiency; and for any strategy
whose expected gain exceeds its expected drawdown, the product
`final x (1 - drawdown)` is maximized at full size. Size is therefore
not a risk knob — exits and the governor are.

**Why these parameters:** the fast/slow pair (8/48) and the momentum
lookback (32) are the only tuned shape parameters, plus the governor
threshold (3%) and cooldown (6 steps). The governor threshold is set
against the assets' own volatility: at 15-minute spacing, RAY's typical
single-candle move is ~0.5%, so a sub-1% governor trips on ordinary
noise and disables the strategy after its first position (verified in
simulation); 3% sits above the noise band and only fires on a genuine
position-level reversal. The slow average (48 candles = 12 hours)
matches the horizon at which these BTC-quoted series actually trend:
in the practice window the second half is essentially one long rising
leg per asset, while sub-hour momentum is mean-reverting (lag-1 return
autocorrelation is negative for ETH and SOL), which is why faster
systems — EMA crosses, Donchian breakouts, tight trailing stops —
were all tested and all lost to fees and whipsaw.

## Exact accounting

The bot keeps a full mirror of the house ledger in BigInt arithmetic:

- balances and quantities in the kit's units (pBTC; quantities in
  10^-12 of a whole unit), `value(q, p) = floor(q * p / 10^12)`,
  `afterFee(x) = floor(x * 9970 / 10000)`;
- **E** exactly as the kit defines it: BTC balance (pending buys still
  count as BTC until they fill) plus every position marked at its
  latest close, no fee;
- order sizes fixed at decision time by the kit's own formulas; fills
  settled at the pending asset's next candle open; an order whose
  asset has no candle at the next step is dropped unfilled, as the
  house rules prescribe.

Because the mirror is exact, the equity the governor watches and the
momentum the rotation ranks are the same numbers the grader settles.

## Determinism

No floats anywhere in the decision path. Moving-average comparisons
are cross-multiplied integer comparisons (`sumFast * 48` vs
`sumSlow * 8`); momentum rankings compare `close_x * closeOld_y`
against `close_y * closeOld_x`; the governor compares
`E * 100 < peak * 97`. The two runs the kit performs therefore produce
byte-identical decision streams by construction, not by luck — the
kit's local grade confirms "reproduced byte for byte". No randomness,
no network, no clock: the only inputs are the candles themselves.

## Validation on the practice window

Measured with the entry's own simulator (`sim.ts`), which replicates
the kit's dataset assembly, BTC quoting, ledger and scoring, and
confirmed to the pBTC by the kit's `grade-local`:

| window | score (BTC) | final BTC | worst DD | filled trades |
| --- | --- | --- | --- | --- |
| full 288 steps | 0.988745390992 | 1.047247375963 | 5.5862% | 19 (ETH 7, SOL 3, RAY 9) |
| steps 0–143 | 0.963849341625 | 0.991837353794 | 2.8218% | 7 |
| steps 144–287 | 1.045082895087 | 1.067409262242 | 2.0916% | 4 |

For reference on the same window: buy-and-hold scores 1.0689 (ETH),
1.0261 (SOL), 1.0404 (RAY) with drawdowns of 1.8–4.7%, and the kit's
own momentum baseline scores 0.6209. The first half of the window is
choppy and sideways in BTC terms (buy-and-hold is flat there); the
second half is a broad rising leg, which the rotation captures.

An honest note on the practice leaderboard's top: a dynamic-programming
bound computed on this window shows that even *perfect foresight*
(close-to-close fills, no lag) reaches only ≈1.436 BTC overall and
≈1.102 in the first half. The top practice entries (≈1.39) sit at that
foresight frontier — they are leg schedules fitted to this exact,
already-known window. They cannot transfer to the final window, which
is recorded after entries close. This entry deliberately optimizes for
transfer instead: three shape parameters, regime logic that means the
same thing on any window, and a governor that caps position-level
damage when a trend fails — accepting a mid-pack practice score as
the price of a strategy that is still itself on unseen data.
