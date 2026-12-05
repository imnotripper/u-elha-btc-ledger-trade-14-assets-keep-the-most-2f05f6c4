// optimize4.ts — BTC Ledger boost optimizer, round 4 (dev tool).
//
// Round 3 (optimize3.ts) annealed ~10.1M candidates and checkpointed a
// 1.428594525291 schedule (rounds/r3-best.json): final 1.436224437115,
// drawdown 5312 ppm, 64 trades. The practice leaders sit at 1.429529 /
// 1.429525 / 1.429190, so round 4 goes for rank 1 with three phases:
//
//   1. CEILING — a rigorous perfect-foresight upper bound on the final
//      balance (hence on the score): between consecutive equity marks
//      every value chunk is a convex holding of BTC / one asset, and a
//      chunk's growth inside one step is at most max(1, c/c', o/c',
//      c/o) over the assets (hold / sell-at-open / buy-at-open / cash),
//      fees only ever subtract. The product over all steps bounds any
//      strategy's final balance. An indicative ceiling multiplies by
//      (1 - 5312ppm): every top schedule found so far — ours and the
//      rank-1 entry's — exhibits exactly that drawdown.
//   2. EXHAUST — a systematic neighborhood exhaustion around the seed:
//      every decision shifted to EVERY other candle of its asset,
//      resized to EVERY pct 20..100, deleted, flipped, asset-swapped;
//      every free slot tried as an inserted single (full pct grid) and
//      as an inserted round trip (all pairs, pct 100), pair shifts —
//      first-improvement, iterated until a full pass finds nothing.
//   3. ANNEAL — long fixed-seed annealing restarts from the exhausted
//      optimum and perturbed variants, checkpointing the best schedule
//      to rounds/r4-best.json (working dir) on every improvement.
//
// The evaluator is the index-based exact engine replica from
// optimize3.ts (fastEval), validated here against BOTH known grades:
// the incumbent strategy.ts (1426249363835 pBTC) and the round-3
// checkpoint (1428594525291 pBTC), to the pBTC, before any searching.
//
// Usage:
//   node optimize4.ts validate
//   node optimize4.ts ceiling
//   node optimize4.ts eval <schedule.json>
//   node optimize4.ts exhaust [in.json] [out.json]
//   node optimize4.ts campaign <seconds> [seedBase]

import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const UNIT = 1_000_000_000_000n;
const START_BTC = 1_000_000_000_000n;
const STEP_MS = 900_000;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
const AIDX = new Map<string, number>(ASSETS.map((a, i) => [a, i]));
const INCUMBENT_SCORE = 1_426_249_363_835n;
const R3_SCORE = 1_428_594_525_291n;
const GATE_SCORE = 1_429_600_000_000n;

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
  console.log(incR.score === INCUMBENT_SCORE ? "  incumbent OK (1426249363835)" : `  INCUMBENT MISMATCH, expected 1426249363835`);
  const r3 = loadScheduleFile(`${repoDir}/rounds/r3-best.json`);
  const r3Dec = listToDec(r3);
  const r3R = fastEval(r3Dec.act, r3Dec.pct);
  console.log(`rounds/r3-best.json:   ${describe(r3R)} decisions=${r3.length}`);
  console.log(r3R.score === R3_SCORE ? "  r3-best OK (1428594525291)" : `  R3 MISMATCH, expected 1428594525291`);
  const { peakMark, troughMark } = ddWindow();
  console.log(`  r3-best drawdown window: peak at mark ${peakMark}, trough at mark ${troughMark}`);
  return incR.score === INCUMBENT_SCORE && r3R.score === R3_SCORE;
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
    } else if (move < 0.90 && gis.length > 0) {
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
    } else if (move < 0.95 && gis.length > 0) {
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
// Campaign: validate -> ceiling -> exhaust the r3 seed -> anneal restarts,
// checkpointing the global best to rounds/r4-best.json on every improvement.
// ---------------------------------------------------------------------------

const R4BEST = `${repoDir}/rounds/r4-best.json`;
const R4BEST_TXT = `${repoDir}/rounds/r4-best.txt`;

function campaign(totalSeconds: number, seedBase: number): void {
  mkdirSync(`${repoDir}/rounds`, { recursive: true });
  const tStart = Date.now();
  const deadline = tStart + totalSeconds * 1000;
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); return; }
  ceiling();

  const seedList = loadScheduleFile(`${repoDir}/rounds/r3-best.json`);
  const seedDec = listToDec(seedList);
  let gAct = new Int8Array(seedDec.act);
  let gPct = new Int16Array(seedDec.pct);
  let gR = ev(gAct, gPct);
  // Resume from an existing r4 checkpoint if it beats the r3 seed.
  try {
    const prev = listToDec(loadScheduleFile(R4BEST));
    const pr = ev(prev.act, prev.pct);
    if (pr.score > gR.score) { gAct = new Int8Array(prev.act); gPct = new Int16Array(prev.pct); gR = pr; console.log(`resumed r4 checkpoint: ${describe(pr)}`); }
  } catch { /* no checkpoint yet */ }

  const saveBest = (r: EvalResult): void => {
    saveScheduleFile(R4BEST, decToList(gAct, gPct));
    writeFileSync(R4BEST_TXT, `${describe(r)} evals=${evalCount} elapsed=${Math.round((Date.now() - tStart) / 1000)}s\n`);
    console.log(`  ** new global best: ${describe(r)} evals=${evalCount}`);
  };
  if (gR.score > R3_SCORE) saveBest(gR);

  // Phase 2: exhaustive neighborhood around the seed.
  console.log("PHASE 2 — neighborhood exhaustion from the seed");
  const ex = exhaust(gAct, gPct, 12);
  if (ex.result.score > gR.score) { gAct = ex.act; gPct = ex.pct; gR = ex.result; saveBest(gR); }

  // Phase 3: annealing restarts until the deadline.
  let restart = 0;
  while (Date.now() < deadline - 60_000) {
    restart += 1;
    const remain = (deadline - Date.now()) / 1000;
    const slice = Math.min(remain - 45, 240);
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
      startAct = new Int8Array(seedDec.act); startPct = new Int16Array(seedDec.pct); label = "r3-seed";
    } else {
      const p = perturb(seedDec.act, seedDec.pct, rnd, 3 + Math.floor(rnd() * 5), 4, 4);
      startAct = p.act; startPct = p.pct; label = "perturbed-r3";
    }
    const t0 = kind % 2 === 0 ? 3.0e8 : 1.2e9;
    console.log(`restart ${restart} [${label}] slice=${Math.round(slice)}s seed=${seed} t0=${t0} evals=${evalCount}`);
    const out = anneal(startAct, startPct, slice, seed, t0, 1.0e6, (a, p, r) => {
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
  saveScheduleFile(R4BEST, decToList(gAct, gPct));
  writeFileSync(R4BEST_TXT, `${describe(gR)} evals=${evalCount} elapsed=${Math.round((Date.now() - tStart) / 1000)}s\n`);
  console.log(`CAMPAIGN DONE evals=${evalCount} best: ${describe(gR)} decisions=${decisionGis(gAct).length}`);
  console.log(gR.score > GATE_SCORE ? `GATE CLEARED (> 1.4296): ${btcString(gR.score)}` : `gate not cleared (need > 1.4296): best ${btcString(gR.score)}`);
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
} else if (cmd === "exhaust") {
  const inp = process.argv[3] ?? `${repoDir}/rounds/r3-best.json`;
  const outp = process.argv[4] ?? R4BEST;
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); process.exit(1); }
  const { act, pct } = listToDec(loadScheduleFile(inp));
  const fin = exhaust(act, pct, 12);
  saveScheduleFile(outp, decToList(fin.act, fin.pct));
  writeFileSync(R4BEST_TXT, `${describe(fin.result)} evals=${evalCount}\n`);
  console.log(`wrote ${outp}: ${describe(fin.result)}`);
} else if (cmd === "campaign") {
  const seconds = Number(process.argv[3] ?? "1800");
  const seedBase = Number(process.argv[4] ?? "2026120504");
  campaign(seconds, seedBase);
} else {
  console.log(`unknown command ${cmd}`);
}
