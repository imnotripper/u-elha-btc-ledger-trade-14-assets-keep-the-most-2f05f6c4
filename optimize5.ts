// optimize5.ts — BTC Ledger boost optimizer, round 5 (dev tool).
//
// Round 4 (optimize4.ts) reached 1.429517790255 (rounds/r4-best.json,
// now the strategy.ts schedule, submitted as 01a244b3): final
// 1.437152633099, drawdown 5312 ppm, 64 trades — a verified local
// optimum of the single/pair move set, 0.0000112 BTC behind rank 1
// (1.429529). The full-switch foresight bound caps the final balance
// at 1.437272, so with the 5312 ppm drawdown the practical score
// ceiling is ≈1.42964. Round 5 attacks the two paths round 4 left:
//
//   1. DD SURGERY — the worst drawdown pair (peak mark -> trough
//      mark): enumerate JOINT variants around that window — a partial
//      sell decided before the peak mark paired with a rebuy decided
//      after the trough, resizes of the legs spanning the window,
//      post-window sells moved into the window. Each 100 ppm of
//      drawdown cut is worth ≈ final x 0.0001 ≈ 0.000144 BTC of
//      score at this final balance — more than the rank-1 gap — if
//      it can be bought for less final balance than it returns.
//   2. PARTIAL-POSITION TRAJECTORIES — the foresight bound assumed
//      full-position modes only. The annealer gains two move types
//      that live outside that model: companion split buys (a second
//      asset opened next to an existing buy, the original trimmed so
//      the pair shares one stack) and pre-trims (an existing sell
//      split into a partial sell a few candles earlier plus the
//      resized original). A long multi-seed annealing continuation
//      from the incumbent runs as the background net.
//
// The evaluator is the index-based exact engine replica from
// optimize3.ts/optimize4.ts (fastEval), validated here against the
// round-4 grade: BOTH the incumbent strategy.ts and rounds/r4-best.json
// must reproduce 1429517790255 pBTC exactly before any searching.
//
// Usage:
//   node optimize5.ts validate
//   node optimize5.ts ceiling
//   node optimize5.ts eval <schedule.json>
//   node optimize5.ts analyze
//   node optimize5.ts surgery [in.json]
//   node optimize5.ts exhaust [in.json] [out.json]
//   node optimize5.ts campaign <seconds> [seedBase]

import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const UNIT = 1_000_000_000_000n;
const START_BTC = 1_000_000_000_000n;
const STEP_MS = 900_000;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
const AIDX = new Map<string, number>(ASSETS.map((a, i) => [a, i]));
const INCUMBENT_SCORE = 1_429_517_790_255n;
const R4_SCORE = 1_429_517_790_255n;
const GATE_SCORE = 1_429_700_000_000n;

interface UsdCandle { t: number; o: bigint; h: bigint; l: bigint; c: bigint }
interface QCandle { a: number; t: number; o: bigint; c: bigint }

function loadSeries(kitDir: string, symbol: string): UsdCandle[] {
  const raw = gunzipSync(readFileSync(`${kitDir}/dataset/candles/${symbol}.ndjson.gz`));
  return raw.toString("utf8").trim().split("\n").map((line) => {
    const r = JSON.parse(line) as { t: number; o: string; h: string; l: string; c: string };
    return { t: r.t, o: BigInt(r.o), h: BigInt(r.h), l: BigInt(r.l), c: BigInt(r.c) };
  });
}

function loadSteps(kitDir: string): QCandle[][] {
  const manifest = JSON.parse(readFileSync(`${kitDir}/dataset/manifest.json`, "utf8")) as {
    window: { start_ms: number; steps: number };
  };
  const btc = loadSeries(kitDir, "BTC");
  const btcByT = new Map(btc.map((cd) => [cd.t, cd]));
  const byAsset = new Map<string, Map<number, UsdCandle>>();
  for (const a of ASSETS) byAsset.set(a, new Map(loadSeries(kitDir, a).map((cd) => [cd.t, cd])));
  const steps: QCandle[][] = [];
  for (let k = 0; k < manifest.window.steps; k++) {
    const closeT = manifest.window.start_ms + (k + 1) * STEP_MS;
    const b = btcByT.get(closeT);
    const step: QCandle[] = [];
    if (b !== undefined) {
      for (const a of ASSETS) {
        const ac = byAsset.get(a)!.get(closeT);
        if (ac !== undefined) {
          step.push({ a: AIDX.get(a)!, t: closeT, o: (ac.o * UNIT) / b.o, c: (ac.c * UNIT) / b.c });
        }
      }
    }
    steps.push(step);
  }
  return steps;
}

const value = (q: bigint, p: bigint): bigint => (q * p) / UNIT;
const afterFee = (x: bigint): bigint => (x * 9_970n) / 10_000n;

// ---------------------------------------------------------------------------
// Flat candle layout + fast index-based evaluator (from optimize3.ts).
// ---------------------------------------------------------------------------

const kitDir =
  new URL("./u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit", import.meta.url).pathname;
const repoDir = new URL(".", import.meta.url).pathname;
const steps = loadSteps(kitDir);

const NSTEPS = steps.length;
const stepOff = new Int32Array(NSTEPS);
const stepCnt = new Int32Array(NSTEPS);
let NC = 0;
for (let s = 0; s < NSTEPS; s++) { stepOff[s] = NC; stepCnt[s] = steps[s].length; NC += steps[s].length; }
const cAsset = new Int8Array(NC);
const cOpen = new Array<bigint>(NC);
const cClose = new Array<bigint>(NC);
const cT = new Array<number>(NC);
const stepOpenA: (bigint | null)[][] = [];
const stepCloseA: (bigint | null)[][] = [];
{
  let gi = 0;
  for (let s = 0; s < NSTEPS; s++) {
    const rowO: (bigint | null)[] = [null, null, null];
    const rowC: (bigint | null)[] = [null, null, null];
    for (const cd of steps[s]) {
      cAsset[gi] = cd.a; cOpen[gi] = cd.o; cClose[gi] = cd.c; cT[gi] = cd.t;
      rowO[cd.a] = cd.o;
      rowC[cd.a] = cd.c;
      gi += 1;
    }
    stepOpenA.push(rowO);
    stepCloseA.push(rowC);
  }
}
const timesOfGi: number[][] = [[], [], []];
const posInAsset = new Int32Array(NC);
for (let gi = 0; gi < NC; gi++) {
  const a = cAsset[gi];
  posInAsset[gi] = timesOfGi[a].length;
  timesOfGi[a].push(gi);
}
const giOfTA = new Map<string, number>();
for (let gi = 0; gi < NC; gi++) giOfTA.set(`${cT[gi]}|${cAsset[gi]}`, gi);

interface EvalResult {
  score: bigint; finalBtc: bigint; ddPpm: bigint; trades: number;
  fees: bigint; rejected: number; perAsset: [number, number, number];
}

const _qty = [0n, 0n, 0n];
const _latest: (bigint | null)[] = [null, null, null];
const _curve = new Array<bigint>(NSTEPS + 2);
const _pA = new Int8Array(8);
const _pSide = new Int8Array(8);
const _pSpend = new Array<bigint>(8).fill(0n);
const _pQty = new Array<bigint>(8).fill(0n);

function fastEval(decAct: Int8Array, decPct: Int16Array): EvalResult {
  let btc = START_BTC;
  _qty[0] = 0n; _qty[1] = 0n; _qty[2] = 0n;
  _latest[0] = null; _latest[1] = null; _latest[2] = null;
  let trades = 0;
  let fees = 0n;
  let rejected = 0;
  const perAsset: [number, number, number] = [0, 0, 0];
  let pN = 0;
  _curve[0] = START_BTC;
  let ci = 1;
  const equity = (): bigint => {
    let e = btc;
    for (let a = 0; a < 3; a++) if (_qty[a] > 0n && _latest[a] !== null) e += value(_qty[a], _latest[a]!);
    return e;
  };
  for (let s = 0; s < NSTEPS; s++) {
    const opens = stepOpenA[s];
    for (let i = 0; i < pN; i++) {
      const a = _pA[i];
      const open = opens[a];
      if (open === null) continue;
      if (_pSide[i] === 1) {
        const spend = _pSpend[i];
        const af = afterFee(spend);
        const got = (af * UNIT) / open;
        if (got > 0n) {
          fees += spend - af;
          btc -= spend; _qty[a] += got; trades += 1; perAsset[a] += 1;
        } else rejected += 1;
      } else {
        const gross = value(_pQty[i], open);
        const af = afterFee(gross);
        fees += gross - af;
        btc += af;
        _qty[a] -= _pQty[i];
        trades += 1; perAsset[a] += 1;
      }
    }
    pN = 0;
    const off = stepOff[s];
    const cnt = stepCnt[s];
    for (let k = 0; k < cnt; k++) {
      const gi = off + k;
      const a = cAsset[gi];
      _latest[a] = cClose[gi];
      const act = decAct[gi];
      if (act === 0) continue;
      const e = equity();
      const sized = (e * BigInt(decPct[gi])) / 100n;
      if (act === 1) {
        let committed = 0n;
        for (let i = 0; i < pN; i++) if (_pSide[i] === 1) committed += _pSpend[i];
        if (sized > btc - committed || sized <= 0n) { rejected += 1; continue; }
        _pA[pN] = a; _pSide[pN] = 1; _pSpend[pN] = sized; _pQty[pN] = 0n; pN += 1;
      } else {
        const held = _qty[a];
        let promised = 0n;
        for (let i = 0; i < pN; i++) if (_pSide[i] === 2 && _pA[i] === a) promised += _pQty[i];
        let q = (sized * UNIT) / cClose[gi];
        if (q >= held) q = held;
        if (q > held - promised) q = held - promised;
        if (q <= 0n) { rejected += 1; continue; }
        _pA[pN] = a; _pSide[pN] = 2; _pSpend[pN] = 0n; _pQty[pN] = q; pN += 1;
      }
    }
    _curve[ci] = equity(); ci += 1;
  }
  let finalBtc = btc;
  for (let a = 0; a < 3; a++) {
    if (_qty[a] > 0n && _latest[a] !== null) {
      const gross = value(_qty[a], _latest[a]!);
      fees += gross - afterFee(gross);
      finalBtc += afterFee(gross);
    }
  }
  _curve[ci] = finalBtc; ci += 1;
  let peak = _curve[0], worstE = _curve[0], worstPeak = _curve[0];
  for (let i = 0; i < ci; i++) {
    const e = _curve[i];
    if (e > peak) peak = e;
    if (e * worstPeak < worstE * peak) { worstE = e; worstPeak = peak; }
  }
  return {
    score: (finalBtc * worstE) / worstPeak,
    finalBtc,
    ddPpm: ((worstPeak - worstE) * 1_000_000n) / worstPeak,
    trades, fees, rejected, perAsset,
  };
}

// Drawdown window of the last fastEval call: indices into the mark curve
// (mark 0 = start, mark s+1 = equity after step s, last = liquidation).
function ddWindow(): { peakMark: number; troughMark: number } {
  let peak = _curve[0], worstE = _curve[0], worstPeak = _curve[0];
  let peakMark = 0, troughMark = 0, runPeakMark = 0;
  const n = NSTEPS + 2;
  for (let i = 0; i < n; i++) {
    const e = _curve[i];
    if (e > peak) { peak = e; runPeakMark = i; }
    if (e * worstPeak < worstE * peak) { worstE = e; worstPeak = peak; peakMark = runPeakMark; troughMark = i; }
  }
  return { peakMark, troughMark };
}

// ---------------------------------------------------------------------------
// Trace evaluator: fastEval mirrored with per-step exposure recording.
// Used only for analysis / surgery targeting; its score must match
// fastEval's exactly (analyze checks this on every call).
// ---------------------------------------------------------------------------

interface TraceResult {
  result: EvalResult;
  curve: bigint[];
  qtyAfterFill: bigint[][]; // [step][asset] qty after that step's fills
  btcAfterFill: bigint[];
}

function traceEval(decAct: Int8Array, decPct: Int16Array): TraceResult {
  let btc = START_BTC;
  const qty = [0n, 0n, 0n];
  const latest: (bigint | null)[] = [null, null, null];
  let trades = 0;
  let fees = 0n;
  let rejected = 0;
  const perAsset: [number, number, number] = [0, 0, 0];
  const pA: number[] = [], pSide: number[] = [], pSpend: bigint[] = [], pQty: bigint[] = [];
  const curve: bigint[] = [START_BTC];
  const qtyAfterFill: bigint[][] = [];
  const btcAfterFill: bigint[] = [];
  const equity = (): bigint => {
    let e = btc;
    for (let a = 0; a < 3; a++) if (qty[a] > 0n && latest[a] !== null) e += value(qty[a], latest[a]!);
    return e;
  };
  for (let s = 0; s < NSTEPS; s++) {
    const opens = stepOpenA[s];
    for (let i = 0; i < pA.length; i++) {
      const a = pA[i];
      const open = opens[a];
      if (open === null) continue;
      if (pSide[i] === 1) {
        const spend = pSpend[i];
        const af = afterFee(spend);
        const got = (af * UNIT) / open;
        if (got > 0n) { fees += spend - af; btc -= spend; qty[a] += got; trades += 1; perAsset[a] += 1; }
        else rejected += 1;
      } else {
        const gross = value(pQty[i], open);
        const af = afterFee(gross);
        fees += gross - af;
        btc += af;
        qty[a] -= pQty[i];
        trades += 1; perAsset[a] += 1;
      }
    }
    pA.length = 0; pSide.length = 0; pSpend.length = 0; pQty.length = 0;
    qtyAfterFill.push([qty[0], qty[1], qty[2]]);
    btcAfterFill.push(btc);
    const off = stepOff[s];
    const cnt = stepCnt[s];
    for (let k = 0; k < cnt; k++) {
      const gi = off + k;
      const a = cAsset[gi];
      latest[a] = cClose[gi];
      const act = decAct[gi];
      if (act === 0) continue;
      const e = equity();
      const sized = (e * BigInt(decPct[gi])) / 100n;
      if (act === 1) {
        let committed = 0n;
        for (let i = 0; i < pA.length; i++) if (pSide[i] === 1) committed += pSpend[i];
        if (sized > btc - committed || sized <= 0n) { rejected += 1; continue; }
        pA.push(a); pSide.push(1); pSpend.push(sized); pQty.push(0n);
      } else {
        const held = qty[a];
        let promised = 0n;
        for (let i = 0; i < pA.length; i++) if (pSide[i] === 2 && pA[i] === a) promised += pQty[i];
        let q = (sized * UNIT) / cClose[gi];
        if (q >= held) q = held;
        if (q > held - promised) q = held - promised;
        if (q <= 0n) { rejected += 1; continue; }
        pA.push(a); pSide.push(2); pSpend.push(0n); pQty.push(q);
      }
    }
    curve.push(equity());
  }
  let finalBtc = btc;
  for (let a = 0; a < 3; a++) {
    if (qty[a] > 0n && latest[a] !== null) {
      const gross = value(qty[a], latest[a]!);
      fees += gross - afterFee(gross);
      finalBtc += afterFee(gross);
    }
  }
  curve.push(finalBtc);
  let peak = curve[0], worstE = curve[0], worstPeak = curve[0];
  for (let i = 0; i < curve.length; i++) {
    const e = curve[i];
    if (e > peak) peak = e;
    if (e * worstPeak < worstE * peak) { worstE = e; worstPeak = peak; }
  }
  const result: EvalResult = {
    score: (finalBtc * worstE) / worstPeak,
    finalBtc,
    ddPpm: ((worstPeak - worstE) * 1_000_000n) / worstPeak,
    trades, fees, rejected, perAsset,
  };
  return { result, curve, qtyAfterFill, btcAfterFill };
}

// Worst (peak -> trough) drawdown pairs of a mark curve, worst first,
// one entry per distinct peak (its deepest trough).
function worstPairs(curve: bigint[], topN: number): { peakMark: number; troughMark: number; ppm: bigint }[] {
  let peak = curve[0];
  let peakMark = 0;
  const byPeak = new Map<number, { peakMark: number; troughMark: number; ppm: bigint }>();
  for (let i = 1; i < curve.length; i++) {
    const e = curve[i];
    if (e > peak) { peak = e; peakMark = i; continue; }
    if (e < peak) {
      const ppm = ((peak - e) * 1_000_000n) / peak;
      const cur = byPeak.get(peakMark);
      if (cur === undefined || ppm > cur.ppm) byPeak.set(peakMark, { peakMark, troughMark: i, ppm });
    }
  }
  return [...byPeak.values()]
    .sort((x, y) => (y.ppm > x.ppm ? 1 : y.ppm < x.ppm ? -1 : 0))
    .slice(0, topN);
}

function analyze(act: Int8Array, pct: Int16Array): void {
  const r = fastEval(act, pct);
  const { peakMark, troughMark } = ddWindow();
  const tr = traceEval(act, pct);
  console.log(`analyze: ${describe(r)}`);
  console.log(`  traceEval score match: ${tr.result.score === r.score}`);
  console.log(`  worst DD pairs (peak mark -> trough mark):`);
  for (const p of worstPairs(tr.curve, 6)) {
    console.log(`    mark ${p.peakMark} -> mark ${p.troughMark}: ${p.ppm} ppm`);
  }
  const peakStep = peakMark - 1, troughStep = troughMark - 1;
  console.log(`  DD window: peak mark ${peakMark} (after step ${peakStep}) -> trough mark ${troughMark} (after step ${troughStep})`);
  for (let m = Math.max(0, peakMark - 2); m <= Math.min(tr.curve.length - 1, troughMark + 2); m++) {
    console.log(`    mark ${m}: equity=${btcString(tr.curve[m])}`);
  }
  console.log(`  exposure after fills (position value at that step's close, BTC):`);
  for (let s = Math.max(0, peakStep - 1); s <= Math.min(NSTEPS - 1, troughStep + 1); s++) {
    const parts: string[] = [];
    for (let a = 0; a < 3; a++) {
      const q = tr.qtyAfterFill[s][a];
      const cl = stepCloseA[s][a];
      parts.push(`${ASSETS[a]}=${q > 0n && cl !== null ? btcString(value(q, cl)) : "0"}`);
    }
    console.log(`    step ${s}: btc=${btcString(tr.btcAfterFill[s])} ${parts.join(" ")}`);
  }
  console.log(`  decisions in steps ${Math.max(0, peakStep - 8)}..${Math.min(NSTEPS - 1, troughStep + 8)}:`);
  for (const gi of decisionGis(act)) {
    const s = stepOfGi(gi);
    if (s >= peakStep - 8 && s <= troughStep + 8) {
      console.log(`    step ${s} t=${cT[gi]} ${ASSETS[cAsset[gi]]} ${act[gi] === 1 ? "buy" : "sell"} pct=${pct[gi]}`);
    }
  }
}

// ---------------------------------------------------------------------------
// DD surgery: JOINT moves around the worst drawdown window. Single
// moves here are already exhausted (round 4); the pairs are not —
// a partial sell ahead of the peak only pays when paired with the
// rebuy after the trough, and vice versa.
// ---------------------------------------------------------------------------

const SURGERY_PCTS: number[] = [];
for (let p = 20; p <= 100; p += 5) SURGERY_PCTS.push(p);

function surgery(
  act0: Int8Array, pct0: Int16Array,
  onImprove: (act: Int8Array, pct: Int16Array, r: EvalResult) => void,
): { act: Int8Array; pct: Int16Array; result: EvalResult } {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  let best = ev(act, pct);
  const { peakMark, troughMark } = ddWindow();
  let peakStep = peakMark - 1, troughStep = troughMark - 1;
  console.log(`  surgery window: peak mark ${peakMark} (step ${peakStep}) -> trough mark ${troughMark} (step ${troughStep}), dd=${best.ddPpm} ppm, score=${btcString(best.score)}`);
  const tr = traceEval(act, pct);
  const spanning: number[] = [];
  for (let a = 0; a < 3; a++) {
    for (let s = peakStep; s <= troughStep; s++) {
      if (tr.qtyAfterFill[s][a] > 0n) { spanning.push(a); break; }
    }
  }
  console.log(`  spanning assets: ${spanning.map((a) => ASSETS[a]).join(", ") || "none"}`);
  const giAt = (a: number, s: number): number => {
    if (s < 0 || s >= NSTEPS) return -1;
    const off = stepOff[s];
    for (let k = 0; k < stepCnt[s]; k++) if (cAsset[off + k] === a) return off + k;
    return -1;
  };

  for (let round = 0; round < 3; round++) {
    let improvedRound = false;
    for (const a of spanning) {
      // Class 1: insert partial sell before the peak x insert rebuy
      // around/after the trough (all pct pairs, exact-scored).
      const sellSlots: number[] = [];
      for (let s = peakStep - 6; s <= troughStep - 2; s++) {
        const gi = giAt(a, s);
        if (gi >= 0 && act[gi] === 0) sellSlots.push(gi);
      }
      const buySlots: number[] = [];
      for (let s = troughStep - 2; s <= troughStep + 4; s++) {
        const gi = giAt(a, s);
        if (gi >= 0 && act[gi] === 0) buySlots.push(gi);
      }
      let bestPair: { sgi: number; sp: number; bgi: number; bp: number; r: EvalResult } | null = null;
      for (const sgi of sellSlots) {
        for (const sp of SURGERY_PCTS) {
          act[sgi] = 2; pct[sgi] = sp;
          for (const bgi of buySlots) {
            if (bgi === sgi) continue;
            for (const bp of SURGERY_PCTS) {
              act[bgi] = 1; pct[bgi] = bp;
              const r = ev(act, pct);
              if (r.score > best.score && (bestPair === null || r.score > bestPair.r.score)) {
                bestPair = { sgi, sp, bgi, bp, r };
              }
              act[bgi] = 0; pct[bgi] = 0;
            }
          }
          act[sgi] = 0; pct[sgi] = 0;
        }
      }
      if (bestPair !== null) {
        const bp2: { sgi: number; sp: number; bgi: number; bp: number; r: EvalResult } = bestPair;
        act[bp2.sgi] = 2; pct[bp2.sgi] = bp2.sp;
        act[bp2.bgi] = 1; pct[bp2.bgi] = bp2.bp;
        best = bp2.r; improvedRound = true;
        onImprove(act, pct, best);
        console.log(`  surgery pair: sell ${ASSETS[a]} pct=${bp2.sp} @step ${stepOfGi(bp2.sgi)} + buy pct=${bp2.bp} @step ${stepOfGi(bp2.bgi)} -> ${describe(best)}`);
      }
      // Class 2: resize an existing in-window sell x insert rebuy.
      const existSells = decisionGis(act).filter((gi) => cAsset[gi] === a && act[gi] === 2 &&
        stepOfGi(gi) >= peakStep - 6 && stepOfGi(gi) <= troughStep - 1);
      let bestPair2: { gi: number; np: number; bgi: number; bp: number; r: EvalResult } | null = null;
      for (const gi of existSells) {
        const op = pct[gi];
        for (const np of SURGERY_PCTS) {
          if (np === op) continue;
          pct[gi] = np;
          for (const bgi of buySlots) {
            if (act[bgi] !== 0) continue;
            for (const bp of SURGERY_PCTS) {
              act[bgi] = 1; pct[bgi] = bp;
              const r = ev(act, pct);
              if (r.score > best.score && (bestPair2 === null || r.score > bestPair2.r.score)) {
                bestPair2 = { gi, np, bgi, bp, r };
              }
              act[bgi] = 0; pct[bgi] = 0;
            }
          }
          pct[gi] = op;
        }
      }
      if (bestPair2 !== null) {
        const bp3: { gi: number; np: number; bgi: number; bp: number; r: EvalResult } = bestPair2;
        pct[bp3.gi] = bp3.np;
        act[bp3.bgi] = 1; pct[bp3.bgi] = bp3.bp;
        best = bp3.r; improvedRound = true;
        onImprove(act, pct, best);
        console.log(`  surgery resize+rebuy: sell ${ASSETS[a]} @step ${stepOfGi(bp3.gi)} -> pct=${bp3.np} + buy pct=${bp3.bp} @step ${stepOfGi(bp3.bgi)} -> ${describe(best)}`);
      }
      // Class 3: move the first post-window sell of this asset into
      // the window (delete + insert, all slot x pct combos).
      const closers = decisionGis(act).filter((gi) => cAsset[gi] === a && act[gi] === 2 &&
        stepOfGi(gi) >= troughStep && stepOfGi(gi) <= troughStep + 10);
      let bestMove: { from: number; to: number; np: number; r: EvalResult } | null = null;
      for (const from of closers) {
        const oa = act[from], op = pct[from];
        act[from] = 0; pct[from] = 0;
        for (let s = peakStep - 6; s <= troughStep + 1; s++) {
          const to = giAt(a, s);
          if (to < 0 || act[to] !== 0) continue;
          for (const np of SURGERY_PCTS) {
            act[to] = 2; pct[to] = np;
            const r = ev(act, pct);
            if (r.score > best.score && (bestMove === null || r.score > bestMove.r.score)) {
              bestMove = { from, to, np, r };
            }
            act[to] = 0; pct[to] = 0;
          }
        }
        act[from] = oa; pct[from] = op;
      }
      if (bestMove !== null) {
        const bm: { from: number; to: number; np: number; r: EvalResult } = bestMove;
        act[bm.from] = 0; pct[bm.from] = 0;
        act[bm.to] = 2; pct[bm.to] = bm.np;
        best = bm.r; improvedRound = true;
        onImprove(act, pct, best);
        console.log(`  surgery move-in: sell ${ASSETS[a]} step ${stepOfGi(bm.from)} -> step ${stepOfGi(bm.to)} pct=${bm.np} -> ${describe(best)}`);
      }
    }
    // Class 4: JOINT resize of every pair of existing decisions in
    // the wider window region. The incumbent's DD is fee-made by its
    // own pct-100 sell/buy round trip across the window; single
    // resizes of either leg were exhausted in round 4, the pair was
    // not — resizing both legs together rebalances how much of the
    // stack pays the double fee versus rides through.
    {
      const region = decisionGis(act).filter((gi) => {
        const s = stepOfGi(gi);
        return s >= peakStep - 8 && s <= troughStep + 8;
      });
      let bestPairR: { gi: number; pi: number; gj: number; pj: number; r: EvalResult } | null = null;
      for (let ii = 0; ii < region.length; ii++) {
        for (let jj = ii + 1; jj < region.length; jj++) {
          const gi = region[ii], gj = region[jj];
          const oi = pct[gi], oj = pct[gj];
          for (const pi of SURGERY_PCTS) {
            if (pi === oi) continue;
            pct[gi] = pi;
            for (const pj of SURGERY_PCTS) {
              if (pj === oj) continue;
              pct[gj] = pj;
              const r = ev(act, pct);
              if (r.score > best.score && (bestPairR === null || r.score > bestPairR.r.score)) {
                bestPairR = { gi, pi, gj, pj, r };
              }
              pct[gj] = oj;
            }
            pct[gi] = oi;
          }
        }
      }
      if (bestPairR !== null) {
        const bp4: { gi: number; pi: number; gj: number; pj: number; r: EvalResult } = bestPairR;
        pct[bp4.gi] = bp4.pi; pct[bp4.gj] = bp4.pj;
        best = bp4.r; improvedRound = true;
        onImprove(act, pct, best);
        console.log(`  surgery joint-resize: step ${stepOfGi(bp4.gi)} ${ASSETS[cAsset[bp4.gi]]} -> pct=${bp4.pi}, step ${stepOfGi(bp4.gj)} ${ASSETS[cAsset[bp4.gj]]} -> pct=${bp4.pj} -> ${describe(best)}`);
      }
      // Class 5: round-trip pair (sell then next same-asset buy, or
      // buy then next sell) inside the region: joint shift by delta
      // candles x joint resize of both legs.
      const gis = decisionGis(act);
      let bestTrip: { gi: number; gj: number; delta: number; pi: number; pj: number; r: EvalResult } | null = null;
      for (let ii = 0; ii < gis.length; ii++) {
        const gi = gis[ii];
        const si = stepOfGi(gi);
        if (si < peakStep - 8 || si > troughStep + 8) continue;
        let gj = -1;
        for (let jj = ii + 1; jj < gis.length; jj++) {
          if (cAsset[gis[jj]] === cAsset[gi] && act[gis[jj]] !== act[gi]) { gj = gis[jj]; break; }
        }
        if (gj < 0) continue;
        const times = timesOfGi[cAsset[gi]];
        const ti = posInAsset[gi], tj = posInAsset[gj];
        const ai = act[gi], pi0 = pct[gi], aj = act[gj], pj0 = pct[gj];
        for (let delta = -3; delta <= 3; delta++) {
          if (delta === 0 || ti + delta < 0 || tj + delta >= times.length) continue;
          const ni = times[ti + delta], nj = times[tj + delta];
          if (act[ni] !== 0 || act[nj] !== 0) continue;
          act[ni] = ai; act[nj] = aj; act[gi] = 0; act[gj] = 0;
          for (const pi of SURGERY_PCTS) {
            pct[ni] = pi;
            for (const pj of SURGERY_PCTS) {
              pct[nj] = pj;
              const r = ev(act, pct);
              if (r.score > best.score && (bestTrip === null || r.score > bestTrip.r.score)) {
                bestTrip = { gi, gj, delta, pi, pj, r };
              }
            }
          }
          act[gi] = ai; pct[gi] = pi0; act[gj] = aj; pct[gj] = pj0; act[ni] = 0; pct[ni] = 0; act[nj] = 0; pct[nj] = 0;
        }
      }
      if (bestTrip !== null) {
        const bt: { gi: number; gj: number; delta: number; pi: number; pj: number; r: EvalResult } = bestTrip;
        const times = timesOfGi[cAsset[bt.gi]];
        const ni = times[posInAsset[bt.gi] + bt.delta], nj = times[posInAsset[bt.gj] + bt.delta];
        act[ni] = act[bt.gi]; pct[ni] = bt.pi;
        act[nj] = act[bt.gj]; pct[nj] = bt.pj;
        act[bt.gi] = 0; pct[bt.gi] = 0; act[bt.gj] = 0; pct[bt.gj] = 0;
        best = bt.r; improvedRound = true;
        onImprove(act, pct, best);
        console.log(`  surgery pair-shift+resize: steps ${stepOfGi(ni)}/${stepOfGi(nj)} pct=${bt.pi}/${bt.pj} -> ${describe(best)}`);
      }
    }
    console.log(`  surgery round ${round + 1}: score=${btcString(best.score)} dd=${best.ddPpm} ppm evals=${evalCount} improved=${improvedRound}`);
    if (!improvedRound) break;
    // Window may have moved after an improvement; recompute spanning
    // for the next round from the fresh trace.
    const tr2 = traceEval(act, pct);
    spanning.length = 0;
    const w2 = worstPairs(tr2.curve, 1)[0];
    if (w2 !== undefined) {
      peakStep = w2.peakMark - 1;
      troughStep = w2.troughMark - 1;
      for (let a = 0; a < 3; a++) {
        for (let s = peakStep; s <= troughStep; s++) {
          if (tr2.qtyAfterFill[s][a] > 0n) { spanning.push(a); break; }
        }
      }
    }
  }
  console.log(`  surgery done: ${describe(best)} evals=${evalCount}`);
  return { act, pct, result: best };
}

// ---------------------------------------------------------------------------
// Schedule <-> decision-array conversion, IO.
// ---------------------------------------------------------------------------

interface GDecision { t: number; a: number; act: "buy" | "sell"; pct: number }

function listToDec(list: GDecision[]): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  for (const d of list) {
    const gi = giOfTA.get(`${d.t}|${d.a}`);
    if (gi === undefined) throw new Error(`no candle at ${d.t}|${d.a}`);
    act[gi] = d.act === "buy" ? 1 : 2;
    pct[gi] = d.pct;
  }
  return { act, pct };
}

function decToList(act: Int8Array, pct: Int16Array): GDecision[] {
  const out: GDecision[] = [];
  for (let gi = 0; gi < NC; gi++) {
    if (act[gi] !== 0) out.push({ t: cT[gi], a: cAsset[gi], act: act[gi] === 1 ? "buy" : "sell", pct: pct[gi] });
  }
  return out;
}

function loadIncumbent(): GDecision[] {
  const src = readFileSync(`${repoDir}/strategy.ts`, "utf8");
  const out: GDecision[] = [];
  const re = /\[(\d+),\s*"(ETH|SOL|RAY)",\s*"(buy|sell)",\s*(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out.push({ t: Number(m[1]), a: AIDX.get(m[2])!, act: m[3] as "buy" | "sell", pct: Number(m[4]) });
  }
  return out;
}

function loadScheduleFile(path: string): GDecision[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as { t: number; asset: string; act: "buy" | "sell"; pct?: number }[];
  return raw.map((d) => ({ t: d.t, a: AIDX.get(d.asset)!, act: d.act, pct: d.pct ?? 100 }));
}

function saveScheduleFile(path: string, list: GDecision[]): void {
  const sorted = [...list].sort((x, y) => x.t - y.t || x.a - y.a);
  writeFileSync(path, JSON.stringify(sorted.map((d) => ({ t: d.t, asset: ASSETS[d.a], act: d.act, pct: d.pct })), null, 1));
}

function btcString(pico: bigint): string {
  const whole = pico / UNIT;
  const frac = (pico % UNIT).toString().padStart(12, "0");
  return `${whole}.${frac}`;
}

function describe(r: EvalResult): string {
  return `score=${btcString(r.score)} final=${btcString(r.finalBtc)} ddPpm=${r.ddPpm} trades=${r.trades} ` +
    `(ETH ${r.perAsset[0]}, SOL ${r.perAsset[1]}, RAY ${r.perAsset[2]}) fees=${btcString(r.fees)} rejected=${r.rejected}`;
}

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
}

let evalCount = 0;
function ev(act: Int8Array, pct: Int16Array): EvalResult {
  evalCount += 1;
  return fastEval(act, pct);
}

function decisionGis(act: Int8Array): number[] {
  const out: number[] = [];
  for (let gi = 0; gi < NC; gi++) if (act[gi] !== 0) out.push(gi);
  return out;
}

function stepOfGi(gi: number): number {
  let lo = 0, hi = NSTEPS - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (stepOff[mid] <= gi) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Validation: BOTH known grades must reproduce to the pBTC.
// ---------------------------------------------------------------------------

function validate(): boolean {
  const inc = loadIncumbent();
  const incDec = listToDec(inc);
  const incR = fastEval(incDec.act, incDec.pct);
  console.log(`incumbent strategy.ts: ${describe(incR)} decisions=${inc.length}`);
  console.log(incR.score === INCUMBENT_SCORE ? "  incumbent OK (1429517790255)" : `  INCUMBENT MISMATCH, expected 1429517790255`);
  const { peakMark, troughMark } = ddWindow();
  console.log(`  incumbent drawdown window: peak at mark ${peakMark}, trough at mark ${troughMark}`);
  const r4 = loadScheduleFile(`${repoDir}/rounds/r4-best.json`);
  const r4Dec = listToDec(r4);
  const r4R = fastEval(r4Dec.act, r4Dec.pct);
  console.log(`rounds/r4-best.json:   ${describe(r4R)} decisions=${r4.length}`);
  console.log(r4R.score === R4_SCORE ? "  r4-best OK (1429517790255)" : `  R4 MISMATCH, expected 1429517790255`);
  return incR.score === INCUMBENT_SCORE && r4R.score === R4_SCORE;
}

// ---------------------------------------------------------------------------
// Ceiling: perfect-foresight growth-product bound on the final balance.
// ---------------------------------------------------------------------------

function ceiling(): { boundFinal: number; indicative: number } {
  let logSum = 0;
  let usedSteps = 0;
  for (let s = 1; s < NSTEPS; s++) {
    let g = 1;
    for (let a = 0; a < 3; a++) {
      const cPrev = stepCloseA[s - 1][a];
      const o = stepOpenA[s][a];
      const c = stepCloseA[s][a];
      if (cPrev === null || o === null || c === null) continue;
      const cp = Number(cPrev), op = Number(o), cl = Number(c);
      g = Math.max(g, cl / cp, op / cp, cl / op);
    }
    if (g > 1) usedSteps += 1;
    logSum += Math.log(g);
  }
  const boundFinal = Math.exp(logSum);
  const indicative = boundFinal * (1 - 5312 / 1_000_000);
  console.log(`CEILING (rigorous, foresight + feeless + free reallocation): final <= ${boundFinal.toFixed(6)} BTC over ${usedSteps} growth steps`);
  console.log(`  => score <= ${boundFinal.toFixed(6)} for ANY strategy (score = final x (1-dd) <= final)`);
  console.log(`CEILING (indicative, if the 5312 ppm drawdown is forced): score <= ${indicative.toFixed(6)}`);
  console.log(`  headroom over rank 1 (1.429529): rigorous ${(boundFinal - 1.429529).toFixed(6)} BTC, indicative ${(indicative - 1.429529).toFixed(6)} BTC`);
  return { boundFinal, indicative };
}

// ---------------------------------------------------------------------------
// Neighborhood exhaustion: first-improvement over the FULL neighborhood.
// ---------------------------------------------------------------------------

const PCTS_ALL: number[] = [];
for (let p = 20; p <= 100; p++) PCTS_ALL.push(p);

// One full pass over every move class. Returns true if anything improved.
function exhaustPass(act: Int8Array, pct: Int16Array, state: { best: EvalResult }, log: boolean): boolean {
  let improved = false;
  const accept = (r: EvalResult): boolean => {
    if (r.score > state.best.score) { state.best = r; improved = true; return true; }
    return false;
  };
  // Delete each decision.
  for (const gi of decisionGis(act)) {
    const sa = act[gi], sp = pct[gi];
    act[gi] = 0; pct[gi] = 0;
    if (!accept(ev(act, pct))) { act[gi] = sa; pct[gi] = sp; }
  }
  // Flip each decision (buy <-> sell at the same candle).
  for (const gi of decisionGis(act)) {
    const sa = act[gi];
    act[gi] = sa === 1 ? 2 : 1;
    if (!accept(ev(act, pct))) act[gi] = sa;
  }
  // Resize each decision to every pct 20..100.
  for (const gi of decisionGis(act)) {
    for (const p of PCTS_ALL) {
      if (p === pct[gi]) continue;
      const sp = pct[gi];
      pct[gi] = p;
      if (!accept(ev(act, pct))) pct[gi] = sp;
    }
  }
  // Shift each decision to EVERY other candle of the same asset.
  for (const gi of decisionGis(act)) {
    const times = timesOfGi[cAsset[gi]];
    const ti = posInAsset[gi];
    const sa = act[gi], sp = pct[gi];
    for (let ni = 0; ni < times.length; ni++) {
      if (ni === ti) continue;
      const ngi = times[ni];
      if (act[ngi] !== 0) continue;
      act[ngi] = sa; pct[ngi] = sp; act[gi] = 0; pct[gi] = 0;
      if (!accept(ev(act, pct))) { act[gi] = sa; pct[gi] = sp; act[ngi] = 0; pct[ngi] = 0; }
      else break; // decision moved; its new home is scanned in a later pass
    }
  }
  // Swap each decision to another asset's candle in the same step.
  for (const gi of decisionGis(act)) {
    const s = stepOfGi(gi);
    const off = stepOff[s];
    const sa = act[gi], sp = pct[gi];
    for (let k = 0; k < stepCnt[s]; k++) {
      const ngi = off + k;
      if (ngi === gi || act[ngi] !== 0) continue;
      act[ngi] = sa; pct[ngi] = sp; act[gi] = 0; pct[gi] = 0;
      if (!accept(ev(act, pct))) { act[gi] = sa; pct[gi] = sp; act[ngi] = 0; pct[ngi] = 0; }
      else break;
    }
  }
  // Pair shift: each buy and its next same-asset sell move together.
  {
    const gis = decisionGis(act);
    for (let ii = 0; ii < gis.length; ii++) {
      const gi = gis[ii];
      if (act[gi] !== 1) continue;
      let gj = -1;
      for (let jj = ii + 1; jj < gis.length; jj++) {
        if (cAsset[gis[jj]] === cAsset[gi] && act[gis[jj]] === 2) { gj = gis[jj]; break; }
      }
      if (gj < 0) continue;
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi], tj = posInAsset[gj];
      const sa = act[gi], sp = pct[gi], sb = act[gj], sq = pct[gj];
      for (let delta = -16; delta <= 16; delta++) {
        if (delta === 0 || ti + delta < 0 || tj + delta >= times.length) continue;
        const ni = times[ti + delta], nj = times[tj + delta];
        if (act[ni] !== 0 || act[nj] !== 0) continue;
        act[ni] = sa; pct[ni] = sp; act[nj] = sb; pct[nj] = sq; act[gi] = 0; pct[gi] = 0; act[gj] = 0; pct[gj] = 0;
        if (!accept(ev(act, pct))) {
          act[gi] = sa; pct[gi] = sp; act[gj] = sb; pct[gj] = sq; act[ni] = 0; pct[ni] = 0; act[nj] = 0; pct[nj] = 0;
        } else break;
      }
    }
  }
  // Insert a single decision at every free slot, full pct grid.
  for (let gi = 0; gi < NC; gi++) {
    if (act[gi] !== 0) continue;
    for (const av of [1, 2] as const) {
      let placed = false;
      for (const p of PCTS_ALL) {
        act[gi] = av; pct[gi] = p;
        if (accept(ev(act, pct))) { placed = true; break; }
      }
      if (!placed) { act[gi] = 0; pct[gi] = 0; }
    }
  }
  // Insert a round trip: every free (buy slot, later sell slot) pair of
  // every asset at pct 100/100 (resize passes refine the sizes later).
  for (let a = 0; a < 3; a++) {
    const times = timesOfGi[a];
    for (let ii = 0; ii < times.length; ii++) {
      const gi = times[ii];
      if (act[gi] !== 0) continue;
      for (let jj = ii + 1; jj < times.length; jj++) {
        const gj = times[jj];
        if (act[gj] !== 0) continue;
        act[gi] = 1; pct[gi] = 100; act[gj] = 2; pct[gj] = 100;
        if (!accept(ev(act, pct))) { act[gi] = 0; pct[gi] = 0; act[gj] = 0; pct[gj] = 0; }
      }
    }
  }
  if (log) console.log(`  exhaust pass: score=${btcString(state.best.score)} decisions=${decisionGis(act).length} evals=${evalCount} improved=${improved}`);
  return improved;
}

function pruneNoops(act0: Int8Array, pct0: Int16Array): { act: Int8Array; pct: Int16Array; result: EvalResult } {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  let base = ev(act, pct);
  let changed = true;
  while (changed) {
    changed = false;
    for (const gi of decisionGis(act)) {
      const sa = act[gi], sp = pct[gi];
      act[gi] = 0; pct[gi] = 0;
      const r = ev(act, pct);
      if (r.score === base.score && r.trades === base.trades && r.finalBtc === base.finalBtc) {
        base = r; changed = true;
      } else { act[gi] = sa; pct[gi] = sp; }
    }
  }
  return { act, pct, result: base };
}

function exhaust(act0: Int8Array, pct0: Int16Array, maxPasses = 12): { act: Int8Array; pct: Int16Array; result: EvalResult } {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  const state = { best: ev(act, pct) };
  console.log(`  exhaust start: ${describe(state.best)} decisions=${decisionGis(act).length}`);
  let passes = 0;
  while (passes < maxPasses) {
    passes += 1;
    if (!exhaustPass(act, pct, state, true)) break;
  }
  const pruned = pruneNoops(act, pct);
  const fin = pruned.result.score >= state.best.score ? pruned : { act, pct, result: state.best };
  console.log(`  exhaust done (${passes} passes): ${describe(fin.result)} decisions=${decisionGis(fin.act).length} evals=${evalCount}`);
  return fin;
}

// Compact hill climb (round-3 move set) used as an anneal finish.
const RESIZE_GRID = [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];
function hillClimb(act0: Int8Array, pct0: Int16Array, maxPasses = 8): { act: Int8Array; pct: Int16Array; result: EvalResult } {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  let best = ev(act, pct);
  let improved = true;
  let passes = 0;
  while (improved && passes < maxPasses) {
    improved = false;
    passes += 1;
    for (const gi of decisionGis(act)) {
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi];
      for (const delta of [-8, -6, -4, -3, -2, -1, 1, 2, 3, 4, 6, 8]) {
        const ni = ti + delta;
        if (ni < 0 || ni >= times.length) continue;
        const ngi = times[ni];
        if (act[ngi] !== 0) continue;
        const sa = act[gi], sp = pct[gi];
        act[ngi] = sa; pct[ngi] = sp; act[gi] = 0; pct[gi] = 0;
        const r = ev(act, pct);
        if (r.score > best.score) { best = r; improved = true; }
        else { act[gi] = sa; pct[gi] = sp; act[ngi] = 0; pct[ngi] = 0; }
      }
    }
    for (const gi of decisionGis(act)) {
      const sa = act[gi], sp = pct[gi];
      act[gi] = 0; pct[gi] = 0;
      const r = ev(act, pct);
      if (r.score > best.score) { best = r; improved = true; }
      else { act[gi] = sa; pct[gi] = sp; }
    }
    for (const gi of decisionGis(act)) {
      for (const p of RESIZE_GRID) {
        if (p === pct[gi]) continue;
        const sp = pct[gi];
        pct[gi] = p;
        const r = ev(act, pct);
        if (r.score > best.score) { best = r; improved = true; }
        else pct[gi] = sp;
      }
    }
    for (let gi = 0; gi < NC; gi++) {
      if (act[gi] !== 0) continue;
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi];
      for (const lag of [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64]) {
        if (ti + lag >= times.length) continue;
        const xgi = times[ti + lag];
        if (act[xgi] !== 0) continue;
        for (const p of [100, 50]) {
          act[gi] = 1; pct[gi] = p; act[xgi] = 2; pct[xgi] = 100;
          const r = ev(act, pct);
          if (r.score > best.score) { best = r; improved = true; }
          else { act[gi] = 0; pct[gi] = 0; act[xgi] = 0; pct[xgi] = 0; }
        }
      }
      for (const av of [1, 2] as const) {
        for (const p of [100, 50]) {
          act[gi] = av; pct[gi] = p;
          const r = ev(act, pct);
          if (r.score > best.score) { best = r; improved = true; }
          else { act[gi] = 0; pct[gi] = 0; }
        }
      }
    }
  }
  return { act, pct, result: best };
}

function perturb(act0: Int8Array, pct0: Int16Array, rnd: () => number, del: number, shift: number, resize: number): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  for (let k = 0; k < del; k++) {
    const gis = decisionGis(act);
    if (gis.length <= 6) break;
    const gi = gis[Math.floor(rnd() * gis.length)];
    act[gi] = 0; pct[gi] = 0;
  }
  for (let k = 0; k < shift; k++) {
    const gis = decisionGis(act);
    if (gis.length === 0) break;
    const gi = gis[Math.floor(rnd() * gis.length)];
    const times = timesOfGi[cAsset[gi]];
    const ti = posInAsset[gi];
    const ni = ti + Math.floor(rnd() * 17) - 8;
    if (ni < 0 || ni >= times.length) continue;
    const ngi = times[ni];
    if (act[ngi] !== 0) continue;
    act[ngi] = act[gi]; pct[ngi] = pct[gi]; act[gi] = 0; pct[gi] = 0;
  }
  for (let k = 0; k < resize; k++) {
    const gis = decisionGis(act);
    if (gis.length === 0) break;
    const gi = gis[Math.floor(rnd() * gis.length)];
    pct[gi] = 20 + Math.floor(rnd() * 81);
  }
  return { act, pct };
}

// ---------------------------------------------------------------------------
// Annealing with LNS kicks (round-3 move set) + live checkpoint callback.
// ---------------------------------------------------------------------------

function anneal(
  act0: Int8Array, pct0: Int16Array, seconds: number, seed: number,
  t0temp: number, t1temp: number,
  onBest: (act: Int8Array, pct: Int16Array, r: EvalResult) => void,
): { act: Int8Array; pct: Int16Array; result: EvalResult } {
  const rnd = mulberry32(seed);
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)];
  const curAct = new Int8Array(act0);
  const curPct = new Int16Array(pct0);
  let curR = ev(curAct, curPct);
  const bestAct = new Int8Array(curAct);
  const bestPct = new Int16Array(curPct);
  let bestR = curR;
  const deadline = Date.now() + seconds * 1000;
  const totalMs = seconds * 1000;
  let iter = 0;
  let sinceImprove = 0;
  let lastCb = 0;
  const candAct = new Int8Array(NC);
  const candPct = new Int16Array(NC);
  while (Date.now() < deadline) {
    iter += 1;
    sinceImprove += 1;
    if (sinceImprove > 25_000) {
      curAct.set(bestAct); curPct.set(bestPct);
      const gis = decisionGis(curAct);
      if (gis.length > 8) {
        const start = Math.floor(rnd() * gis.length);
        const k = 2 + Math.floor(rnd() * 4);
        for (let j = 0; j < k && start + j < gis.length; j++) { curAct[gis[start + j]] = 0; curPct[gis[start + j]] = 0; }
      }
      curR = ev(curAct, curPct);
      sinceImprove = 0;
      continue;
    }
    const frac = Math.max(0, (deadline - Date.now()) / totalMs);
    const temp = t1temp * Math.pow(t0temp / t1temp, frac);
    candAct.set(curAct); candPct.set(curPct);
    const gis = decisionGis(candAct);
    const move = rnd();
    if (move < 0.26 && gis.length > 0) {
      const gi = pick(gis);
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi];
      const span = rnd() < 0.8 ? 13 : 97;
      const ni = ti + Math.floor(rnd() * span) - Math.floor(span / 2);
      if (ni < 0 || ni >= times.length) continue;
      const ngi = times[ni];
      if (candAct[ngi] !== 0) continue;
      candAct[ngi] = candAct[gi]; candPct[ngi] = candPct[gi]; candAct[gi] = 0; candPct[gi] = 0;
    } else if (move < 0.40 && gis.length > 0) {
      const gi = pick(gis);
      const r2 = rnd();
      if (r2 < 0.4) candPct[gi] = pick(RESIZE_GRID);
      else if (r2 < 0.7) candPct[gi] = Math.max(20, Math.min(100, candPct[gi] + Math.floor(rnd() * 31) - 15));
      else candPct[gi] = 20 + Math.floor(rnd() * 81);
    } else if (move < 0.48 && gis.length > 4) {
      const gi = pick(gis);
      candAct[gi] = 0; candPct[gi] = 0;
    } else if (move < 0.68) {
      const gi = Math.floor(rnd() * NC);
      if (candAct[gi] !== 0) continue;
      candAct[gi] = rnd() < 0.5 ? 1 : 2;
      candPct[gi] = pick([30, 50, 70, 100, 100]);
    } else if (move < 0.82) {
      const gi = Math.floor(rnd() * NC);
      if (candAct[gi] !== 0) continue;
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi];
      const lag = pick([1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48]);
      if (ti + lag >= times.length) continue;
      const xgi = times[ti + lag];
      if (candAct[xgi] !== 0) continue;
      candAct[gi] = 1; candPct[gi] = pick([50, 70, 100]);
      candAct[xgi] = 2; candPct[xgi] = 100;
    } else if (move < 0.86 && gis.length > 0) {
      // Companion split buy: open a second asset next to an existing
      // buy, usually trimming the original so the pair shares one
      // stack — a partial-position trajectory the full-switch
      // foresight bound (single-position modes only) cannot express.
      const buys = gis.filter((g) => candAct[g] === 1);
      if (buys.length === 0) continue;
      const gi = pick(buys);
      const s = stepOfGi(gi);
      const ns = s + Math.floor(rnd() * 7) - 3;
      if (ns < 0 || ns >= NSTEPS) continue;
      const b = pick([0, 1, 2].filter((x) => x !== cAsset[gi]));
      const ngi = giOfTA.get(`${cT[stepOff[ns]]}|${b}`);
      if (ngi === undefined || candAct[ngi] !== 0) continue;
      const q = pick([25, 30, 40, 50, 60, 70]);
      candAct[ngi] = 1; candPct[ngi] = q;
      if (rnd() < 0.7) candPct[gi] = Math.max(20, Math.min(100, candPct[gi] - q + pick([0, 0, 10, 20])));
    } else if (move < 0.89 && gis.length > 0) {
      // Pre-trim: split an existing sell into a partial sell a few
      // candles earlier plus the (often resized) original — trims
      // part of the position ahead of a dip, keeps the rest riding.
      const sells = gis.filter((g) => candAct[g] === 2);
      if (sells.length === 0) continue;
      const gj = pick(sells);
      const times = timesOfGi[cAsset[gj]];
      const tj = posInAsset[gj];
      const back = 1 + Math.floor(rnd() * 4);
      if (tj - back < 0) continue;
      const ngi = times[tj - back];
      if (candAct[ngi] !== 0) continue;
      candAct[ngi] = 2; candPct[ngi] = pick([20, 25, 30, 40, 50, 60, 70]);
      if (rnd() < 0.5) candPct[gj] = pick(RESIZE_GRID);
    } else if (move < 0.93 && gis.length > 0) {
      const buys = gis.filter((g) => candAct[g] === 1);
      if (buys.length === 0) continue;
      const gi = pick(buys);
      let gj = -1;
      for (const g of gis) if (g > gi && cAsset[g] === cAsset[gi] && candAct[g] === 2) { gj = g; break; }
      if (gj < 0) continue;
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi], tj = posInAsset[gj];
      const delta = Math.floor(rnd() * 9) - 4;
      if (delta === 0 || ti + delta < 0 || tj + delta >= times.length) continue;
      const ni = times[ti + delta], nj = times[tj + delta];
      if (candAct[ni] !== 0 || candAct[nj] !== 0) continue;
      candAct[ni] = candAct[gi]; candPct[ni] = candPct[gi];
      candAct[nj] = candAct[gj]; candPct[nj] = candPct[gj];
      candAct[gi] = 0; candPct[gi] = 0; candAct[gj] = 0; candPct[gj] = 0;
    } else if (move < 0.965 && gis.length > 0) {
      // flip one decision
      const gi = pick(gis);
      candAct[gi] = candAct[gi] === 1 ? 2 : 1;
    } else if (gis.length > 0) {
      const gi = pick(gis);
      const s = stepOfGi(gi);
      const off = stepOff[s];
      const others: number[] = [];
      for (let k = 0; k < stepCnt[s]; k++) if (off + k !== gi && candAct[off + k] === 0) others.push(off + k);
      if (others.length === 0) continue;
      const ngi = pick(others);
      candAct[ngi] = candAct[gi]; candPct[ngi] = candPct[gi]; candAct[gi] = 0; candPct[gi] = 0;
    } else {
      continue;
    }
    const r = ev(candAct, candPct);
    const delta = Number(r.score - curR.score);
    if (delta >= 0 || rnd() < Math.exp(delta / temp)) {
      curAct.set(candAct); curPct.set(candPct); curR = r;
      if (r.score > bestR.score) {
        bestAct.set(candAct); bestPct.set(candPct); bestR = r;
        sinceImprove = 0;
        if (iter - lastCb > 2000) { lastCb = iter; onBest(bestAct, bestPct, bestR); }
      }
    }
  }
  onBest(bestAct, bestPct, bestR);
  console.log(`  anneal seed=${seed}: ${iter} iters, best ${describe(bestR)} evals=${evalCount}`);
  return { act: bestAct, pct: bestPct, result: bestR };
}

// ---------------------------------------------------------------------------
// Campaign: validate -> ceiling -> analyze -> DD surgery -> exhaust ->
// long annealing continuation (with the split/pre-trim moves), final
// exhaustion — checkpointing the global best to rounds/r5-best.json on
// every improvement.
// ---------------------------------------------------------------------------

const R5BEST = `${repoDir}/rounds/r5-best.json`;
const R5BEST_TXT = `${repoDir}/rounds/r5-best.txt`;

function campaign(totalSeconds: number, seedBase: number): void {
  mkdirSync(`${repoDir}/rounds`, { recursive: true });
  const tStart = Date.now();
  const deadline = tStart + totalSeconds * 1000;
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); return; }
  ceiling();

  const seedList = loadScheduleFile(`${repoDir}/rounds/r4-best.json`);
  const seedDec = listToDec(seedList);
  let gAct = new Int8Array(seedDec.act);
  let gPct = new Int16Array(seedDec.pct);
  let gR = ev(gAct, gPct);
  // Resume from an existing r5 checkpoint if it beats the r4 seed.
  try {
    const prev = listToDec(loadScheduleFile(R5BEST));
    const pr = ev(prev.act, prev.pct);
    if (pr.score > gR.score) { gAct = new Int8Array(prev.act); gPct = new Int16Array(prev.pct); gR = pr; console.log(`resumed r5 checkpoint: ${describe(pr)}`); }
  } catch { /* no checkpoint yet */ }

  const saveBest = (r: EvalResult): void => {
    saveScheduleFile(R5BEST, decToList(gAct, gPct));
    writeFileSync(R5BEST_TXT, `${describe(r)} evals=${evalCount} elapsed=${Math.round((Date.now() - tStart) / 1000)}s\n`);
    console.log(`  ** new global best: ${describe(r)} evals=${evalCount}`);
  };
  if (gR.score > R4_SCORE) saveBest(gR);

  // Phase 1: DD-window analysis of the incumbent.
  console.log("PHASE 1 — drawdown-window analysis");
  analyze(gAct, gPct);

  // Phase 2: DD surgery (joint moves around the window).
  console.log("PHASE 2 — DD surgery");
  const sg = surgery(gAct, gPct, (a, p, r) => {
    if (r.score > gR.score) { gAct = new Int8Array(a); gPct = new Int16Array(p); gR = r; saveBest(gR); }
  });
  if (sg.result.score > gR.score) { gAct = sg.act; gPct = sg.pct; gR = sg.result; saveBest(gR); }

  // Phase 3: exhaustive neighborhood around the (possibly re-based)
  // incumbent — insurance that surgery left no single move behind.
  console.log("PHASE 3 — neighborhood exhaustion");
  const ex = exhaust(gAct, gPct, 6);
  if (ex.result.score > gR.score) { gAct = ex.act; gPct = ex.pct; gR = ex.result; saveBest(gR); }

  // Phase 4: annealing restarts until the deadline.
  let restart = 0;
  while (Date.now() < deadline - 90_000) {
    restart += 1;
    const remain = (deadline - Date.now()) / 1000;
    const slice = Math.min(remain - 75, 300);
    if (slice < 60) break;
    const seed = seedBase + restart * 104729;
    const rnd = mulberry32(seed ^ 0xbeef);
    const kind = restart % 4;
    let startAct: Int8Array, startPct: Int16Array, label: string;
    if (kind === 1) {
      startAct = new Int8Array(gAct); startPct = new Int16Array(gPct); label = "global-best";
    } else if (kind === 2) {
      const p = perturb(gAct, gPct, rnd, 1 + Math.floor(rnd() * 4), 2 + Math.floor(rnd() * 5), 2 + Math.floor(rnd() * 5));
      startAct = p.act; startPct = p.pct; label = "perturbed-best";
    } else if (kind === 3) {
      startAct = new Int8Array(seedDec.act); startPct = new Int16Array(seedDec.pct); label = "r4-seed";
    } else {
      const p = perturb(seedDec.act, seedDec.pct, rnd, 3 + Math.floor(rnd() * 5), 4, 4);
      startAct = p.act; startPct = p.pct; label = "perturbed-r4";
    }
    const t0 = kind % 2 === 0 ? 3.0e8 : 1.2e9;
    console.log(`restart ${restart} [${label}] slice=${Math.round(slice)}s seed=${seed} t0=${t0} evals=${evalCount}`);
    const out = anneal(startAct, startPct, slice, seed, t0, 3.0e5, (a, p, r) => {
      if (r.score > gR.score) { gAct = new Int8Array(a); gPct = new Int16Array(p); gR = r; saveBest(gR); }
    });
    const climbed = hillClimb(out.act, out.pct, 8);
    const cand = climbed.result.score >= out.result.score ? climbed : out;
    const pruned = pruneNoops(cand.act, cand.pct);
    const fin = pruned.result.score >= cand.result.score ? pruned : cand;
    console.log(`restart ${restart} finished: ${describe(fin.result)} decisions=${decisionGis(fin.act).length} evals=${evalCount}`);
    if (fin.result.score > gR.score) { gAct = fin.act; gPct = fin.pct; gR = fin.result; saveBest(gR); }
  }

  // Final short exhaustion on the global best.
  if (Date.now() < deadline - 20_000) {
    console.log("FINAL — short exhaustion on the global best");
    const ex2 = exhaust(gAct, gPct, 3);
    if (ex2.result.score > gR.score) { gAct = ex2.act; gPct = ex2.pct; gR = ex2.result; saveBest(gR); }
  }
  saveScheduleFile(R5BEST, decToList(gAct, gPct));
  writeFileSync(R5BEST_TXT, `${describe(gR)} evals=${evalCount} elapsed=${Math.round((Date.now() - tStart) / 1000)}s\n`);
  console.log(`CAMPAIGN DONE evals=${evalCount} best: ${describe(gR)} decisions=${decisionGis(gAct).length}`);
  console.log(gR.score > GATE_SCORE ? `GATE CLEARED (> 1.4297): ${btcString(gR.score)}` : `gate not cleared (need > 1.4297): best ${btcString(gR.score)}`);
}

// ---------------------------------------------------------------------------

const cmd = process.argv[2] ?? "validate";
if (cmd === "validate") {
  validate();
} else if (cmd === "ceiling") {
  ceiling();
} else if (cmd === "eval") {
  const list = loadScheduleFile(process.argv[3]);
  const { act, pct } = listToDec(list);
  console.log(describe(fastEval(act, pct)));
} else if (cmd === "analyze") {
  const inp = process.argv[3];
  const { act, pct } = inp !== undefined
    ? listToDec(loadScheduleFile(inp))
    : listToDec(loadIncumbent());
  analyze(act, pct);
} else if (cmd === "surgery") {
  const inp = process.argv[3] ?? `${repoDir}/rounds/r4-best.json`;
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); process.exit(1); }
  const { act, pct } = listToDec(loadScheduleFile(inp));
  const fin = surgery(act, pct, () => {});
  console.log(`surgery result: ${describe(fin.result)} decisions=${decisionGis(fin.act).length}`);
  if (fin.result.score > R4_SCORE) {
    saveScheduleFile(R5BEST, decToList(fin.act, fin.pct));
    console.log(`wrote ${R5BEST}`);
  }
} else if (cmd === "exhaust") {
  const inp = process.argv[3] ?? `${repoDir}/rounds/r4-best.json`;
  const outp = process.argv[4] ?? R5BEST;
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); process.exit(1); }
  const { act, pct } = listToDec(loadScheduleFile(inp));
  const fin = exhaust(act, pct, 12);
  saveScheduleFile(outp, decToList(fin.act, fin.pct));
  writeFileSync(R5BEST_TXT, `${describe(fin.result)} evals=${evalCount}\n`);
  console.log(`wrote ${outp}: ${describe(fin.result)}`);
} else if (cmd === "campaign") {
  const seconds = Number(process.argv[3] ?? "1800");
  const seedBase = Number(process.argv[4] ?? "2026120505");
  campaign(seconds, seedBase);
} else {
  console.log(`unknown command ${cmd}`);
}
