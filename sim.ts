// sim.ts — local simulator for the BTC Ledger entry.
//
// Replicates the kit's replay and scoring exactly, so strategy changes
// can be measured offline against the kit's practice dataset before the
// real grader ever runs:
//
//   - dataset assembly: steps are the window's 15-minute close times; a
//     step carries an asset's candle only when both the asset and BTC
//     have a candle closing at that step (kit dataset.ts semantics);
//   - BTC quoting: the kit's btcQuotedCandle arithmetic — open and close
//     divided by BTC's open and close, high/low widened across the two
//     series exactly as the recorder defines them;
//   - the ledger engine: decisions sized on total holdings E at decision
//     time, 0.3% fee on every fill, orders filled at the next step's
//     opens in decision order, positions closed at the end at their
//     latest close with the same fee;
//   - the score: final BTC times one minus the worst drawdown, computed
//     as an exact fraction and floored once, as the kit does.
//
// It drives the real LedgerBot from strategy.ts — the same code main.ts
// serves — through a fresh engine for the full window and for each half
// separately (steps 0-143 and 144-287, each starting flat from 1 BTC),
// which is the split-half anti-overfit check used while tuning.
//
// Usage: node sim.ts [kit-dir]
//   kit-dir defaults to the extracted kit next to this file.

import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { LedgerBot, UNIVERSE, type Asset } from "./strategy.ts";

const UNIT = 1_000_000_000_000n;
const START_BTC = 1_000_000_000_000n;
const STEP_MS = 900_000;

interface UsdCandle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

interface QuotedCandle {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

function loadSeries(kitDir: string, symbol: string): UsdCandle[] {
  const raw = gunzipSync(readFileSync(`${kitDir}/dataset/candles/${symbol}.ndjson.gz`));
  return raw
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const r = JSON.parse(line) as { t: number; o: string; h: string; l: string; c: string };
      return { t: r.t, o: BigInt(r.o), h: BigInt(r.h), l: BigInt(r.l), c: BigInt(r.c) };
    });
}

/** The kit's BTC quoting of one asset candle against BTC's candle. */
function btcQuotedCandle(asset: string, a: UsdCandle, b: UsdCandle): QuotedCandle {
  const o = (a.o * UNIT) / b.o;
  const c = (a.c * UNIT) / b.c;
  const hWide = (a.h * UNIT) / b.l;
  const lWide = (a.l * UNIT) / b.h;
  const h = o > c ? (o > hWide ? o : hWide) : c > hWide ? c : hWide;
  const l = o < c ? (o < lWide ? o : lWide) : c < lWide ? c : lWide;
  return { asset, t: a.t, o, h, l, c };
}

function loadSteps(kitDir: string): QuotedCandle[][] {
  const manifest = JSON.parse(readFileSync(`${kitDir}/dataset/manifest.json`, "utf8")) as {
    window: { start_ms: number; steps: number };
  };
  const btc = loadSeries(kitDir, "BTC");
  const btcByT = new Map(btc.map((cd) => [cd.t, cd]));
  const byAsset = new Map<string, Map<number, UsdCandle>>();
  for (const a of UNIVERSE) {
    byAsset.set(a, new Map(loadSeries(kitDir, a).map((cd) => [cd.t, cd])));
  }
  const steps: QuotedCandle[][] = [];
  for (let k = 0; k < manifest.window.steps; k++) {
    const closeT = manifest.window.start_ms + (k + 1) * STEP_MS;
    const b = btcByT.get(closeT);
    const step: QuotedCandle[] = [];
    if (b !== undefined) {
      for (const a of UNIVERSE) {
        const ac = byAsset.get(a)!.get(closeT);
        if (ac !== undefined) step.push(btcQuotedCandle(a, ac, b));
      }
    }
    steps.push(step);
  }
  return steps;
}

// ---------------------------------------------------------------------------
// The ledger engine, replicated from the kit's harness semantics.
// ---------------------------------------------------------------------------

interface Pending {
  asset: string;
  side: "buy" | "sell";
  spend: bigint;
  qty: bigint;
}

interface Grade {
  score: bigint;
  finalBtc: bigint;
  ddPpm: bigint;
  trades: number;
}

const value = (q: bigint, p: bigint): bigint => (q * p) / UNIT;
const afterFee = (x: bigint): bigint => (x * 9_970n) / 10_000n;

function parseDecision(text: string): { action: string; pct: number } {
  try {
    const d = JSON.parse(text) as Record<string, unknown>;
    const keys = Object.keys(d).sort().join(",");
    if (d.action === "hold" && keys === "action") return { action: "hold", pct: 0 };
    if (
      (d.action === "buy" || d.action === "sell") &&
      keys === "action,pct" &&
      typeof d.pct === "number" &&
      Number.isInteger(d.pct) &&
      d.pct >= 20 &&
      d.pct <= 100
    ) {
      return { action: d.action, pct: d.pct };
    }
  } catch {
    /* malformed counts as hold */
  }
  return { action: "hold", pct: 0 };
}

function grade(steps: QuotedCandle[][]): Grade {
  const bot = new LedgerBot();
  let btc = START_BTC;
  const qty = new Map<string, bigint>();
  const latest = new Map<string, bigint>();
  let pending: Pending[] = [];
  let trades = 0;
  const equityNow = (): bigint => {
    let e = btc;
    for (const [a, q] of qty) {
      const p = latest.get(a);
      if (q > 0n && p !== undefined) e += value(q, p);
    }
    return e;
  };
  const curve: bigint[] = [START_BTC];

  steps.forEach((step, stepIndex) => {
    void stepIndex;
    // Fill the pending orders at this step's opens, in decision order.
    const openOf = new Map(step.map((cd) => [cd.asset, cd.o]));
    const stillPending: Pending[] = [];
    for (const p of pending) {
      const open = openOf.get(p.asset);
      if (open === undefined) continue; // no candle this step: never fills
      if (p.side === "buy") {
        const got = (afterFee(p.spend) * UNIT) / open;
        if (got > 0n) {
          btc -= p.spend;
          qty.set(p.asset, (qty.get(p.asset) ?? 0n) + got);
          trades += 1;
        }
      } else {
        btc += afterFee(value(p.qty, open));
        qty.set(p.asset, (qty.get(p.asset) ?? 0n) - p.qty);
        trades += 1;
      }
    }
    pending = stillPending;

    for (const cd of step) {
      latest.set(cd.asset, cd.c);
      const decision = parseDecision(bot.onCandle({ asset: cd.asset, t: cd.t, o: cd.o, c: cd.c }));
      if (decision.action === "hold") continue;
      const e = equityNow();
      const sized = (e * BigInt(decision.pct)) / 100n;
      if (decision.action === "buy") {
        const committed = pending
          .filter((p) => p.side === "buy")
          .reduce((s, p) => s + p.spend, 0n);
        if (sized > btc - committed) continue; // rejected
        pending.push({ asset: cd.asset, side: "buy", spend: sized, qty: 0n });
      } else {
        const heldQty = qty.get(cd.asset) ?? 0n;
        const promised = pending
          .filter((p) => p.side === "sell" && p.asset === cd.asset)
          .reduce((s, p) => s + p.qty, 0n);
        let q = (sized * UNIT) / cd.c;
        if (q >= heldQty) q = heldQty;
        if (q > heldQty - promised) q = heldQty - promised;
        if (q <= 0n) continue;
        pending.push({ asset: cd.asset, side: "sell", spend: 0n, qty: q });
      }
    }
    curve.push(equityNow());
  });

  // Closing sale: every remaining position sold at its latest close, fee
  // applied position by position.
  let finalBtc = btc;
  for (const [a, q] of qty) {
    const p = latest.get(a);
    if (q > 0n && p !== undefined) finalBtc += afterFee(value(q, p));
  }
  curve.push(finalBtc);

  // Worst drawdown as an exact fraction: keep the (e, peak) pair with the
  // smallest e/peak, first occurrence on ties.
  let peak = curve[0];
  let worstE = curve[0];
  let worstPeak = curve[0];
  for (const e of curve) {
    if (e > peak) peak = e;
    if (e * worstPeak < worstE * peak) {
      worstE = e;
      worstPeak = peak;
    }
  }
  const score = (finalBtc * worstE) / worstPeak;
  const ddPpm = ((worstPeak - worstE) * 1_000_000n) / worstPeak;
  return { score, finalBtc, ddPpm, trades };
}

// ---------------------------------------------------------------------------

function btcString(pico: bigint): string {
  const whole = pico / UNIT;
  const frac = (pico % UNIT).toString().padStart(12, "0");
  return `${whole}.${frac}`;
}

function report(label: string, g: Grade): void {
  const ddPct = Number(g.ddPpm) / 10_000;
  console.log(
    `${label}: score=${btcString(g.score)} BTC  final=${btcString(g.finalBtc)} BTC  ` +
      `worstDD=${ddPct.toFixed(2)}% (${g.ddPpm} ppm)  filledTrades=${g.trades}`,
  );
}

const kitDir =
  process.argv[2] ??
  new URL("./u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit", import.meta.url).pathname;

const steps = loadSteps(kitDir);
console.log(`loaded ${steps.length} steps, ${steps.reduce((s, x) => s + x.length, 0)} candle lines`);
report("FULL  ", grade(steps));
report("HALF 1", grade(steps.slice(0, 144)));
report("HALF 2", grade(steps.slice(144)));
