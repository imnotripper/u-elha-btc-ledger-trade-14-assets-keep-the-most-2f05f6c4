// strategy.ts — BTC Ledger: concentrated trend-rotation state machine.
//
// This module is the whole trading brain of the entry. It is deliberately
// pure: no I/O, no clock, no randomness, no floats. Every price, balance
// and quantity is a BigInt counted in the kit's own units (pBTC = 10^-12
// BTC for money, 10^-12 of a whole unit for quantities), and every
// comparison the strategy makes — moving averages, momentum, the drawdown
// governor — is an exact integer comparison, so the two verification runs
// the kit performs cannot disagree by a single rounding error.
//
// The bot mirrors the house ledger exactly (same E definition, same fee,
// same decision-time sizing, same next-open fills) so that the state it
// reasons about is the state the grader will actually settle.

export interface Candle {
  asset: string;
  /** Close time of the candle, ms since the epoch. */
  t: number;
  /** Open price, pBTC per whole unit. */
  o: bigint;
  /** Close price, pBTC per whole unit. */
  c: bigint;
}

export const UNIVERSE = ["ETH", "SOL", "RAY"] as const;
export type Asset = (typeof UNIVERSE)[number];

const UNIT = 1_000_000_000_000n; // 10^12, the quantity/price scale
const START_BTC = 1_000_000_000_000n; // 1 BTC in pBTC
const FEE_NUM = 9_970n; // keep 99.70% of every trade: a 0.3% fee
const FEE_DEN = 10_000n;

const FAST = 8; // fast SMA length, in candles of the asset itself
const SLOW = 48; // slow SMA length: the regime reference
const ROC = 32; // momentum lookback for ranking and regime breaks
const GOVERNOR_KEEP = 97n; // flatten when equity < 97% of the position peak
const GOVERNOR_DEN = 100n;
const COOLDOWN_STEPS = 6; // steps to sit out after a governor flatten

/** floor(q * p / 10^12): the kit's value() for a quantity at a price. */
function value(q: bigint, p: bigint): bigint {
  return (q * p) / UNIT;
}

/** floor(x * 9970 / 10000): the kit's afterFee(). */
function afterFee(x: bigint): bigint {
  return (x * FEE_NUM) / FEE_DEN;
}

type Side = "buy" | "sell";

interface PendingOrder {
  asset: Asset;
  side: Side;
  /** Close time of the candle the decision was made on. */
  decisionT: number;
  /** Buys: pBTC to spend, fixed at decision time. */
  spend: bigint;
  /** Sells: quantity to sell, fixed at decision time. */
  qty: bigint;
}

type Phase = "flat" | "pending-buy" | "holding" | "pending-sell";

export class LedgerBot {
  // --- ledger mirror (exact integers, same rules as the house engine) ---
  private btc: bigint = START_BTC;
  private qty: Record<Asset, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  private latest: Partial<Record<Asset, bigint>> = {};
  private pending: PendingOrder | null = null;

  // --- strategy state ---
  private phase: Phase = "flat";
  private heldAsset: Asset | null = null;
  private closes: Record<Asset, bigint[]> = { ETH: [], SOL: [], RAY: [] };
  private sumFast: Record<Asset, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  private sumSlow: Record<Asset, bigint> = { ETH: 0n, SOL: 0n, RAY: 0n };
  private peakEquityInPosition: bigint = START_BTC;
  private stepIndex = -1;
  private lastT = -1;
  private cooldownUntilStep = -1;

  /** Total holdings E, exactly as the kit defines it at this moment. */
  private equity(): bigint {
    let e = this.btc;
    for (const a of UNIVERSE) {
      const q = this.qty[a];
      const p = this.latest[a];
      if (q > 0n && p !== undefined) e += value(q, p);
    }
    return e;
  }

  /**
   * Settle the pending order against this candle's open, if this candle is
   * the pending asset's next one. A candle that arrives later than the
   * expected next step means the asset had no candle at that step, and the
   * house rules say such an order never fills: drop it untouched.
   */
  private settlePending(cd: Candle): void {
    const p = this.pending;
    if (p === null || p.asset !== cd.asset) return;
    if (cd.t > p.decisionT + 900_000) {
      this.pending = null;
      this.phase = p.side === "buy" ? "flat" : "holding";
      return;
    }
    if (cd.t < p.decisionT + 900_000) return; // out-of-order line: ignore
    this.pending = null;
    if (p.side === "buy") {
      const got = (afterFee(p.spend) * UNIT) / cd.o;
      if (got > 0n) {
        this.btc -= p.spend;
        this.qty[p.asset] += got;
        this.heldAsset = p.asset;
        this.phase = "holding";
        this.peakEquityInPosition = this.equity();
      } else {
        this.phase = "flat"; // floored to zero at fill: rejected, no BTC taken
      }
    } else {
      const proceeds = afterFee(value(p.qty, cd.o));
      this.btc += proceeds;
      this.qty[p.asset] -= p.qty;
      if (this.qty[p.asset] <= 0n) {
        this.qty[p.asset] = 0n;
        this.heldAsset = null;
        this.phase = "flat";
      } else {
        this.phase = "holding";
      }
    }
  }

  /** Exact SMA comparison: is SMA(FAST) above SMA(SLOW) for this asset? */
  private fastAboveSlow(a: Asset): boolean {
    // sumFast/FAST > sumSlow/SLOW  <=>  sumFast*SLOW > sumSlow*FAST
    return this.sumFast[a] * BigInt(SLOW) > this.sumSlow[a] * BigInt(FAST);
  }

  /** Exact test: is the latest close above SMA(SLOW)? */
  private closeAboveSlow(a: Asset): boolean {
    const h = this.closes[a];
    return h[h.length - 1] * BigInt(SLOW) > this.sumSlow[a];
  }

  /**
   * Momentum comparison without division: ROC_n(x) versus ROC_n(y), where
   * ROC_n = last/old - 1. last_x * old_y ? last_y * old_x decides it, and
   * ROC_n(x) > 0 is simply last_x > old_x. Returns 1, 0 or -1, or null
   * when either asset lacks the history.
   */
  private rocCompare(x: Asset, y: Asset): number | null {
    const hx = this.closes[x];
    const hy = this.closes[y];
    if (hx.length <= ROC || hy.length <= ROC) return null;
    const lhs = hx[hx.length - 1] * hy[hy.length - 1 - ROC];
    const rhs = hy[hy.length - 1] * hx[hx.length - 1 - ROC];
    return lhs > rhs ? 1 : lhs < rhs ? -1 : 0;
  }

  private rocPositive(a: Asset): boolean {
    const h = this.closes[a];
    return h.length > ROC && h[h.length - 1] > h[h.length - 1 - ROC];
  }

  private rocNegative(a: Asset): boolean {
    const h = this.closes[a];
    return h.length > ROC && h[h.length - 1] < h[h.length - 1 - ROC];
  }

  /** Record a close and roll the two SMA windows for that asset. */
  private recordClose(a: Asset, close: bigint): void {
    const h = this.closes[a];
    h.push(close);
    this.sumFast[a] += close;
    if (h.length > FAST) this.sumFast[a] -= h[h.length - 1 - FAST];
    this.sumSlow[a] += close;
    if (h.length > SLOW) this.sumSlow[a] -= h[h.length - 1 - SLOW];
  }

  private decideBuy(a: Asset): string {
    // pct = 100: spend is the whole of E, floored by the kit's own formula.
    const spend = this.equity(); // floor(E * 100 / 100) === E
    this.pending = { asset: a, side: "buy", decisionT: this.lastT, spend, qty: 0n };
    this.phase = "pending-buy";
    return '{"action":"buy","pct":100}';
  }

  private decideSell(a: Asset): string {
    // pct = 100 through the kit's sizing formula; an ask at or above the
    // position closes the whole position.
    const e = this.equity();
    const price = this.latest[a]!;
    let q = (e * UNIT) / price; // floor(floor(E*100/100) * 10^12 / close)
    if (q >= this.qty[a]) q = this.qty[a];
    this.pending = { asset: a, side: "sell", decisionT: this.lastT, spend: 0n, qty: q };
    this.phase = "pending-sell";
    return '{"action":"sell","pct":100}';
  }

  /**
   * Answer one input candle with exactly one decision line for its asset.
   * The caller (main.ts) prints the returned string verbatim.
   */
  onCandle(cd: Candle): string {
    const a = cd.asset as Asset;
    if (cd.t !== this.lastT) {
      this.stepIndex += 1;
      this.lastT = cd.t;
    }
    this.settlePending(cd);
    this.latest[a] = cd.c;
    this.recordClose(a, cd.c);

    if (this.phase === "holding" && this.heldAsset !== null) {
      const held = this.heldAsset;
      const e = this.equity();
      if (e > this.peakEquityInPosition) this.peakEquityInPosition = e;
      if (a !== held) return '{"action":"hold"}';
      // Regime break: the held asset's 32-candle momentum turned negative.
      // Governor: equity fell more than 3% below its peak since entry —
      // flatten to BTC and sit out a short cooldown before any re-entry.
      const governed = e * GOVERNOR_DEN < this.peakEquityInPosition * GOVERNOR_KEEP;
      if (this.rocNegative(held) || governed) {
        if (governed) this.cooldownUntilStep = this.stepIndex + COOLDOWN_STEPS;
        return this.decideSell(held);
      }
      return '{"action":"hold"}';
    }

    if (this.phase !== "flat") return '{"action":"hold"}'; // an order is in flight
    if (this.stepIndex < this.cooldownUntilStep) return '{"action":"hold"}';

    // Flat in BTC: look for the single strongest confirmed uptrend.
    if (this.closes[a].length < SLOW) return '{"action":"hold"}';
    if (!this.fastAboveSlow(a) || !this.closeAboveSlow(a)) return '{"action":"hold"}';
    if (!this.rocPositive(a)) return '{"action":"hold"}';
    for (const other of UNIVERSE) {
      if (other === a) continue;
      const cmp = this.rocCompare(a, other);
      if (cmp !== null && cmp < 0) return '{"action":"hold"}'; // a stronger trend exists
    }
    return this.decideBuy(a);
  }
}
