// optimize17.ts — BTC Ledger boost optimizer, round 16 (dev tool).
//
// ROUND 16 (Bro's final check, 2026-12-06): round 15 polished only
// the 10 most diverse of the 112 in-window DP paths. This file is
// optimize16.ts verbatim (engine, enumeration, sweep, LNS) plus one
// new mode, `sweepall`, which replicates round 15's basin selection
// exactly (asserted against r15-topk.log's logged picks), then
// polishes the OTHER 102 paths with the identical machinery and
// per-basin budget. LNS/sweep windows are built from each seed's own
// top DD windows (ddWindows), so every seed is attacked at its own
// drawdown peaks — including high-final paths whose raw score is
// dragged down by a single dip outside the 240-242 window.
//
// TOP-K DP PATHS (Bro's final idea, 2026-12-06). Rounds 5-14 proved
// the incumbent (rounds/r4-best.json == strategy.ts, score
// 1.429517790255, final 1.437152633099, DD 5312 ppm, 64 trades) is a
// verified local optimum — but every search orbited ITS basin. The
// foresight DP (dpSeed model, optimize12/14) maximizes FINAL only
// (bound 1.437271942784) and only its top-1 path was ever used. This
// round enumerates the top-K COMPLETE DP paths by final balance
// (final in [1.4365, 1.437272]), scores every one with the true
// engine (fastEval), picks 10-20 high-scoring paths that differ MOST
// from the incumbent (different basins), and polishes each with
// round 14's machinery (fine pct sweep + sliding-window LNS, seeded
// from the basin path). A schedule with final 1.43705 / DD 5230 ppm
// would score 1.429534 — rank 1 — so a lower-DD basin wins even with
// a slightly lower final.
//
// The evaluator + SimState/suffix machinery + validate() above are
// copied verbatim from optimize15.ts (engine identical to
// optimize11.ts: reproduces the kit engine to the pico, validate()
// 3/3 references + 15/15 differential test + 80 suffix split checks).
// The sweep/LNS below are optimize15's, generalized to take a seed
// schedule. Acceptance is ALWAYS on the true kit score.
// Every candidate order keeps pct in 20..100 (kit HOLD rule).
//
// Usage:
//   node optimize17.ts validate
//   node optimize17.ts topk [K]     (default K=1000)
//   node optimize17.ts sweepall [K] (default K=5000; round 16)

import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";

const UNIT = 1_000_000_000_000n;
const START_BTC = 1_000_000_000_000n;
const STEP_MS = 900_000;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
const AIDX = new Map<string, number>(ASSETS.map((a, i) => [a, i]));
const INCUMBENT_SCORE = 1_429_517_790_255n;
const TARGET_SCORE = 1_429_600_000_000n; // operative gate: >= 1.4296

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
// Flat candle layout + fast index-based evaluator (copied from optimize11.ts).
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

// gi of asset a's candle in step s, or -1 when the asset has none.
function giAt(a: number, s: number): number {
  if (s < 0 || s >= NSTEPS) return -1;
  const off = stepOff[s];
  for (let k = 0; k < stepCnt[s]; k++) if (cAsset[off + k] === a) return off + k;
  return -1;
}

interface EvalResult {
  score: bigint; finalBtc: bigint; ddPpm: bigint; trades: number;
  fees: bigint; rejected: number; perAsset: [number, number, number];
}

let _lastCurve: bigint[] = [];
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
      // Protocol validity (kit parseDecision): a pct outside 20..100 is
      // a HOLD on the real engine.
      if (decPct[gi] < 20 || decPct[gi] > 100) continue;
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
  _lastCurve = _curve.slice(0, ci);
  return {
    score: (finalBtc * worstE) / worstPeak,
    finalBtc,
    ddPpm: ((worstPeak - worstE) * 1_000_000n) / worstPeak,
    trades, fees, rejected, perAsset,
  };
}

// ---------------------------------------------------------------------------
// Schedule <-> decision-array conversion, IO, small helpers.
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

function stepOfGi(gi: number): number {
  let lo = 0, hi = NSTEPS - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (stepOff[mid] <= gi) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function decisionGis(act: Int8Array): number[] {
  const out: number[] = [];
  for (let gi = 0; gi < NC; gi++) if (act[gi] !== 0) out.push(gi);
  return out;
}

// ---------------------------------------------------------------------------
// Eval counters + full-eval wrapper (acceptance path).
// ---------------------------------------------------------------------------

let fullEvals = 0;
let suffixEvals = 0;

function evalFull(act: Int8Array, pct: Int16Array): EvalResult {
  fullEvals += 1;
  return fastEval(act, pct);
}

// ---------------------------------------------------------------------------
// Prefix-state cache + exact suffix evaluator (LNS screening).
//
// SimState is everything fastEval carries across a step boundary: cash,
// holdings, last closes, the pending orders placed at the previous step
// (they fill at this step's opens), the trade/fee counters, and the
// drawdown fold (running peak + worst (E, peak) pair). simulate() is a
// step-range clone of fastEval's loop; replayPrefix() runs it over
// steps [0, t) and suffixEval() continues from the cached state over
// steps [t, NSTEPS) + final liquidation. validate() proves the pair
// reproduces fastEval to the pico on the references and on random
// local variants before any search trusts it.
// ---------------------------------------------------------------------------

interface SimState {
  btc: bigint;
  qty: [bigint, bigint, bigint];
  latest: (bigint | null)[];
  pA: number[]; pSide: number[]; pSpend: bigint[]; pQty: bigint[];
  trades: number; fees: bigint; rejected: number;
  perAsset: [number, number, number];
  peak: bigint; worstE: bigint; worstPeak: bigint;
}

function freshState(): SimState {
  return {
    btc: START_BTC, qty: [0n, 0n, 0n], latest: [null, null, null],
    pA: [], pSide: [], pSpend: [], pQty: [],
    trades: 0, fees: 0n, rejected: 0, perAsset: [0, 0, 0],
    peak: START_BTC, worstE: START_BTC, worstPeak: START_BTC,
  };
}

function cloneState(st: SimState): SimState {
  return {
    btc: st.btc, qty: [st.qty[0], st.qty[1], st.qty[2]], latest: [...st.latest],
    pA: [...st.pA], pSide: [...st.pSide], pSpend: [...st.pSpend], pQty: [...st.pQty],
    trades: st.trades, fees: st.fees, rejected: st.rejected,
    perAsset: [st.perAsset[0], st.perAsset[1], st.perAsset[2]],
    peak: st.peak, worstE: st.worstE, worstPeak: st.worstPeak,
  };
}

// Run steps [from, to) of the decision arrays against st (mutated).
function simulate(st: SimState, decAct: Int8Array, decPct: Int16Array, from: number, to: number): void {
  const equity = (): bigint => {
    let e = st.btc;
    for (let a = 0; a < 3; a++) if (st.qty[a] > 0n && st.latest[a] !== null) e += value(st.qty[a], st.latest[a]!);
    return e;
  };
  const fold = (e: bigint): void => {
    if (e > st.peak) st.peak = e;
    if (e * st.worstPeak < st.worstE * st.peak) { st.worstE = e; st.worstPeak = st.peak; }
  };
  for (let s = from; s < to; s++) {
    const opens = stepOpenA[s];
    for (let i = 0; i < st.pA.length; i++) {
      const a = st.pA[i];
      const open = opens[a];
      if (open === null) continue;
      if (st.pSide[i] === 1) {
        const spend = st.pSpend[i];
        const af = afterFee(spend);
        const got = (af * UNIT) / open;
        if (got > 0n) {
          st.fees += spend - af;
          st.btc -= spend; st.qty[a] += got; st.trades += 1; st.perAsset[a] += 1;
        } else st.rejected += 1;
      } else {
        const gross = value(st.pQty[i], open);
        const af = afterFee(gross);
        st.fees += gross - af;
        st.btc += af;
        st.qty[a] -= st.pQty[i];
        st.trades += 1; st.perAsset[a] += 1;
      }
    }
    st.pA = []; st.pSide = []; st.pSpend = []; st.pQty = [];
    const off = stepOff[s];
    const cnt = stepCnt[s];
    for (let k = 0; k < cnt; k++) {
      const gi = off + k;
      const a = cAsset[gi];
      st.latest[a] = cClose[gi];
      const act = decAct[gi];
      if (act === 0) continue;
      if (decPct[gi] < 20 || decPct[gi] > 100) continue;
      const e = equity();
      const sized = (e * BigInt(decPct[gi])) / 100n;
      if (act === 1) {
        let committed = 0n;
        for (let i = 0; i < st.pSide.length; i++) if (st.pSide[i] === 1) committed += st.pSpend[i];
        if (sized > st.btc - committed || sized <= 0n) { st.rejected += 1; continue; }
        st.pA.push(a); st.pSide.push(1); st.pSpend.push(sized); st.pQty.push(0n);
      } else {
        const held = st.qty[a];
        let promised = 0n;
        for (let i = 0; i < st.pSide.length; i++) if (st.pSide[i] === 2 && st.pA[i] === a) promised += st.pQty[i];
        let q = (sized * UNIT) / cClose[gi];
        if (q >= held) q = held;
        if (q > held - promised) q = held - promised;
        if (q <= 0n) { st.rejected += 1; continue; }
        st.pA.push(a); st.pSide.push(2); st.pSpend.push(0n); st.pQty.push(q);
      }
    }
    fold(equity());
  }
}

// State at the START of step t (pending = orders placed at step t-1).
function replayPrefix(decAct: Int8Array, decPct: Int16Array, t: number): SimState {
  const st = freshState();
  simulate(st, decAct, decPct, 0, t);
  return st;
}

// Exact full-schedule result, computed from a cached prefix state.
function suffixEval(prefix: SimState, decAct: Int8Array, decPct: Int16Array, fromStep: number): EvalResult {
  suffixEvals += 1;
  const st = cloneState(prefix);
  simulate(st, decAct, decPct, fromStep, NSTEPS);
  let finalBtc = st.btc;
  for (let a = 0; a < 3; a++) {
    if (st.qty[a] > 0n && st.latest[a] !== null) {
      const gross = value(st.qty[a], st.latest[a]!);
      st.fees += gross - afterFee(gross);
      finalBtc += afterFee(gross);
    }
  }
  if (finalBtc > st.peak) st.peak = finalBtc;
  if (finalBtc * st.worstPeak < st.worstE * st.peak) { st.worstE = finalBtc; st.worstPeak = st.peak; }
  return {
    score: (finalBtc * st.worstE) / st.worstPeak,
    finalBtc,
    ddPpm: ((st.worstPeak - st.worstE) * 1_000_000n) / st.worstPeak,
    trades: st.trades, fees: st.fees, rejected: st.rejected, perAsset: st.perAsset,
  };
}

// Worst peak->trough windows of a schedule's curve (curve idx j = equity
// after step j-1; idx 0 = start). Deduped by peak, deepest first.
function ddWindows(act: Int8Array, pct: Int16Array, topN: number): { peakIdx: number; troughIdx: number; ddPpm: bigint }[] {
  evalFull(act, pct);
  const curve = _lastCurve;
  const wins: { peakIdx: number; troughIdx: number; ddPpm: bigint }[] = [];
  let peak = 0n, peakI = 0;
  for (let i = 0; i < curve.length; i++) {
    if (curve[i] > peak) { peak = curve[i]; peakI = i; }
    const dd = ((peak - curve[i]) * 1_000_000n) / peak;
    if (dd > 0n) wins.push({ peakIdx: peakI, troughIdx: i, ddPpm: dd });
  }
  wins.sort((a, b) => (b.ddPpm > a.ddPpm ? 1 : b.ddPpm < a.ddPpm ? -1 : 0));
  const seen = new Set<number>();
  const out: { peakIdx: number; troughIdx: number; ddPpm: bigint }[] = [];
  for (const w of wins) {
    if (seen.has(w.peakIdx)) continue;
    seen.add(w.peakIdx);
    out.push(w);
    if (out.length >= topN) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Validation: every reference schedule must reproduce to the pico, and
// the prefix/suffix evaluator must match fastEval exactly.
// ---------------------------------------------------------------------------

const REFS: { name: string; path: string | null; score: bigint; finalBtc: bigint; ddPpm: bigint }[] = [
  { name: "strategy.ts (incumbent)", path: null, score: 1_429_517_790_255n, finalBtc: 1_437_152_633_099n, ddPpm: 5312n },
  { name: "rounds/r4-best.json", path: "rounds/r4-best.json", score: 1_429_517_790_255n, finalBtc: 1_437_152_633_099n, ddPpm: 5312n },
  // r6's recorded 1.429451182475 is a PHANTOM of round 6's ungated replica:
  // r6-best.json carries 4 sub-20 pct orders the kit treats as HOLDs. Its
  // true engine score (gated replica, same correction as r10) is below.
  { name: "rounds/r6-best.json", path: "rounds/r6-best.json", score: 1_429_219_257_151n, finalBtc: 1_436_852_505_573n, ddPpm: 5312n },
  { name: "rounds/r10-best.json", path: "rounds/r10-best.json", score: 1_429_339_727_780n, finalBtc: 1_436_973_619_619n, ddPpm: 5312n },
];

function validate(): boolean {
  let ok = true;
  for (const ref of REFS) {
    const list = ref.path === null ? loadIncumbent() : loadScheduleFile(`${repoDir}/${ref.path}`);
    const dec = listToDec(list);
    const r = fastEval(dec.act, dec.pct);
    const match = r.score === ref.score && r.finalBtc === ref.finalBtc && r.ddPpm === ref.ddPpm;
    if (!match) ok = false;
    console.log(`${ref.name}: ${describe(r)} decisions=${list.length}`);
    console.log(match
      ? `  OK — score/final/dd match exactly (score=${btcString(ref.score)} final=${btcString(ref.finalBtc)} ddPpm=${ref.ddPpm})`
      : `  MISMATCH — expected score=${btcString(ref.score)} final=${btcString(ref.finalBtc)} ddPpm=${ref.ddPpm}`);
  }
  // Suffix-evaluator equivalence: incumbent + r6 at several split steps,
  // plus random pct variants of the incumbent at random split steps.
  const inc = listToDec(loadScheduleFile(`${repoDir}/rounds/r4-best.json`));
  const r6 = listToDec(loadScheduleFile(`${repoDir}/rounds/r6-best.json`));
  let suffixOk = true;
  const checkSuffix = (act: Int8Array, pct: Int16Array, t: number, label: string): void => {
    const full = fastEval(act, pct);
    const suf = suffixEval(replayPrefix(act, pct, t), act, pct, t);
    if (suf.score !== full.score || suf.finalBtc !== full.finalBtc || suf.ddPpm !== full.ddPpm ||
        suf.trades !== full.trades || suf.fees !== full.fees) {
      suffixOk = false;
      console.log(`  SUFFIX MISMATCH ${label} t=${t}: full=${describe(full)} suffix=${describe(suf)}`);
    }
  };
  for (const t of [0, 1, 50, 100, 150, 200, 239, 240, 241, 287]) {
    checkSuffix(inc.act, inc.pct, t, "incumbent");
    checkSuffix(r6.act, r6.pct, t, "r6");
  }
  const rnd = mulberry32(1401);
  for (let i = 0; i < 60; i++) {
    const act = new Int8Array(inc.act);
    const pct = new Int16Array(inc.pct);
    const gis = decisionGis(act);
    const nMut = 1 + Math.floor(rnd() * 4);
    for (let j = 0; j < nMut; j++) {
      const gi = gis[Math.floor(rnd() * gis.length)];
      pct[gi] = 20 + Math.floor(rnd() * 81);
    }
    checkSuffix(act, pct, Math.floor(rnd() * NSTEPS), `variant${i}`);
  }
  console.log(suffixOk ? "  suffix evaluator OK — identical to fastEval on 80 split checks" : "  SUFFIX EVALUATOR BROKEN");
  if (!suffixOk) ok = false;
  console.log(ok ? "VALIDATION PASSED" : "VALIDATION FAILED");
  return ok;
}

// ---------------------------------------------------------------------------
// Shared search scaffolding: log + best-schedule tracking (round 15).
// ---------------------------------------------------------------------------

let logPath = "";
function log(line: string): void {
  console.log(line);
  if (logPath) appendFileSync(logPath, line + "\n");
}

interface Best {
  act: Int8Array; pct: Int16Array; r: EvalResult;
}

const RANK1_SCORE = 1_429_528_558_583n;

// ---------------------------------------------------------------------------
// K-best foresight DP — dpSeed's transition model (optimize12/14),
// generalized from top-1 to top-K per (layer, state).
//
// Fill-time layers f = 0..NSTEPS-1; state 0 = cash, 1..3 = holding
// ASSETS[state-1]. A path's value is the log of its final-balance
// multiplier (stake-linear model, fee 0.997 per switch leg):
//   cash -> cash        w = 0
//   cash -> a           w = log(FEE)                    (enter at open f+1)
//   a    -> a           w = log(open_a(f+1)/open_a(f))  (hold)
//   a    -> cash        w = log(open_a(f+1)/open_a(f)) + log(FEE)
// Terminal (layer NSTEPS-1): cash keeps its value; holding a adds
// log(close_a(last)/open_a(last)) + log(FEE) (liquidation at the last
// close x fee — dpSeed's terminal rule).
// Per (layer, state) only the K best partial paths survive (standard
// layered-graph K-best truncation; with 4 states and K >= 1000 the
// near-optimal band is dense, so truncation loss is negligible for
// the paths this round cares about). Backpointers per layer allow
// reconstructing every surviving complete path's state sequence.
// ---------------------------------------------------------------------------

function openF(a: number, s: number): number {
  const o = stepOpenA[s][a];
  return o === null ? NaN : Number(o);
}

interface KPath { states: Int8Array; logVal: number }

function kbestDP(K: number): KPath[] {
  const F = NSTEPS;
  const LFEE = Math.log(0.997);
  // holdRet[a][f] = log(open_a(f+1)/open_a(f)) for f in 0..F-2.
  const holdRet: Float64Array[] = [];
  for (let a = 0; a < 3; a++) {
    const hr = new Float64Array(F).fill(-Infinity);
    for (let f = 0; f < F - 1; f++) {
      const o0 = openF(a, f), o1 = openF(a, f + 1);
      if (isFinite(o0) && isFinite(o1) && o0 > 0) hr[f] = Math.log(o1 / o0);
    }
    holdRet.push(hr);
  }
  // Backpointers: bpState[f][s], bpRank[f][s] for layer f >= 1.
  const bpState: Int8Array[][] = [];
  const bpRank: Int32Array[][] = [];
  // Current layer values per state (descending), and counts.
  let cur: Float64Array[] = [new Float64Array(K), new Float64Array(K), new Float64Array(K), new Float64Array(K)];
  let cnt: number[] = [1, 0, 0, 0];
  cur[0][0] = 0;
  const candVal = new Float64Array(4 * K);
  const candPS = new Int8Array(4 * K);
  const candPR = new Int32Array(4 * K);
  for (let f = 0; f < F - 1; f++) {
    const nxt: Float64Array[] = [new Float64Array(K), new Float64Array(K), new Float64Array(K), new Float64Array(K)];
    const nCnt = [0, 0, 0, 0];
    const layerPS: Int8Array[] = [];
    const layerPR: Int32Array[] = [];
    for (let s = 0; s < 4; s++) { layerPS.push(new Int8Array(K)); layerPR.push(new Int32Array(K)); }
    // transitions into each target state: [predState, weight]
    for (let tgt = 0; tgt < 4; tgt++) {
      const preds: { ps: number; w: number }[] = [];
      if (tgt === 0) {
        preds.push({ ps: 0, w: 0 });
        for (let a = 0; a < 3; a++) if (isFinite(holdRet[a][f])) preds.push({ ps: a + 1, w: holdRet[a][f] + LFEE });
      } else {
        const a = tgt - 1;
        if (isFinite(holdRet[a][f])) preds.push({ ps: tgt, w: holdRet[a][f] });
        if (isFinite(openF(a, f + 1))) preds.push({ ps: 0, w: LFEE });
      }
      // merge the predecessors' sorted lists (each shifted by its w)
      let nc = 0;
      for (const { ps, w } of preds) {
        for (let i = 0; i < cnt[ps]; i++) {
          candVal[nc] = cur[ps][i] + w; candPS[nc] = ps; candPR[nc] = i; nc += 1;
        }
      }
      // partial sort: take the top K of nc candidates
      const idx = new Int32Array(nc);
      for (let i = 0; i < nc; i++) idx[i] = i;
      idx.sort((x, y) => candVal[y] - candVal[x]);
      const take = Math.min(K, nc);
      for (let i = 0; i < take; i++) {
        nxt[tgt][i] = candVal[idx[i]];
        layerPS[tgt][i] = candPS[idx[i]];
        layerPR[tgt][i] = candPR[idx[i]];
      }
      nCnt[tgt] = take;
    }
    bpState.push(layerPS);
    bpRank.push(layerPR);
    cur = nxt; cnt = nCnt;
  }
  // Terminal merge: cash as-is; holdings liquidate at last close x fee.
  interface Term { logVal: number; state: number; rank: number }
  const terms: Term[] = [];
  for (let i = 0; i < cnt[0]; i++) terms.push({ logVal: cur[0][i], state: 0, rank: i });
  for (let a = 0; a < 3; a++) {
    const oLast = openF(a, F - 1);
    const cLast = stepCloseA[F - 1][a];
    if (!isFinite(oLast) || cLast === null) continue;
    const w = Math.log(Number(cLast) / oLast) + LFEE;
    for (let i = 0; i < cnt[a + 1]; i++) terms.push({ logVal: cur[a + 1][i] + w, state: a + 1, rank: i });
  }
  terms.sort((x, y) => y.logVal - x.logVal);
  // Reconstruct state sequences via backpointers.
  const out: KPath[] = [];
  for (const t of terms) {
    const states = new Int8Array(F);
    let s = t.state, r = t.rank;
    states[F - 1] = s;
    for (let f = F - 1; f >= 1; f--) {
      const ps = bpState[f - 1][s][r];
      const pr = bpRank[f - 1][s][r];
      s = ps; r = pr;
      states[f - 1] = s;
    }
    out.push({ states, logVal: t.logVal });
  }
  return out;
}

// DP state sequence -> engine decisions (dpSeed's emission verbatim:
// a transition between fill times f-1 and f is decided at step f-1).
function statesToDec(states: Int8Array): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  for (let f = 1; f < NSTEPS; f++) {
    const from = states[f - 1], to = states[f];
    if (from === to) continue;
    if (from >= 1 && to === 0) {
      const gi = giAt(from - 1, f - 1);
      if (gi >= 0) { act[gi] = 2; pct[gi] = 100; }
    } else if (from === 0 && to >= 1) {
      const gi = giAt(to - 1, f - 1);
      if (gi >= 0) { act[gi] = 1; pct[gi] = 100; }
    }
  }
  return { act, pct };
}

// Held asset per fill time (0 = cash) for an arbitrary schedule, by
// replaying the engine state step by step (position after each step's
// fills). Used for basin distance vs the incumbent.
function heldAtOf(act: Int8Array, pct: Int16Array): Int8Array {
  const held = new Int8Array(NSTEPS);
  const st = freshState();
  let multi = 0;
  for (let s = 0; s < NSTEPS; s++) {
    simulate(st, act, pct, s, s + 1);
    let bestA = 0, bestQ = 0n;
    let nPos = 0;
    for (let a = 0; a < 3; a++) if (st.qty[a] > 0n) { nPos += 1; if (st.qty[a] > bestQ) { bestQ = st.qty[a]; bestA = a + 1; } }
    if (nPos > 1) multi += 1;
    held[s] = bestA;
  }
  if (multi > 0) log(`  note: schedule holds >1 asset at ${multi} steps (largest position used for distance)`);
  return held;
}

function stateDistance(x: Int8Array, y: Int8Array): number {
  let d = 0;
  for (let i = 0; i < NSTEPS; i++) if (x[i] !== y[i]) d += 1;
  return d;
}

// ---------------------------------------------------------------------------
// Mode: sweep — optimize15's fine pct coordinate sweep + local
// insertion probes, generalized to an arbitrary seed schedule.
// ---------------------------------------------------------------------------

function sweepFrom(seedAct: Int8Array, seedPct: Int16Array, tag: string): Best {
  const t0 = Date.now();
  let lastImprove = Date.now();
  const act = new Int8Array(seedAct);
  const pct = new Int16Array(seedPct);
  let best: Best = { act: new Int8Array(act), pct: new Int16Array(pct), r: evalFull(act, pct) };
  log(`  [${tag}] sweep start: ${describe(best.r)}`);

  const probeSteps = (): Set<number> => {
    const set = new Set<number>();
    for (const gi of decisionGis(act)) {
      const s = stepOfGi(gi);
      for (let d = -5; d <= 5; d++) if (s + d >= 0 && s + d < NSTEPS) set.add(s + d);
    }
    for (const w of ddWindows(act, pct, 6)) {
      for (let s = Math.max(0, w.peakIdx - 4); s <= Math.min(NSTEPS - 1, w.troughIdx + 1); s++) set.add(s);
    }
    return set;
  };

  for (let pass = 1; pass <= 60; pass++) {
    let improved = false;
    for (const gi of decisionGis(act)) {
      const curPct = pct[gi];
      let bestPct = curPct;
      let bestR: EvalResult | null = null;
      for (let p = 20; p <= 99; p++) {
        if (p === curPct) continue;
        pct[gi] = p;
        const r = evalFull(act, pct);
        if (bestR === null || r.score > bestR.score) { bestR = r; bestPct = p; }
      }
      pct[gi] = curPct;
      if (bestR !== null && bestR.score > best.r.score) {
        pct[gi] = bestPct;
        best = { act: new Int8Array(act), pct: new Int16Array(pct), r: bestR };
        improved = true; lastImprove = Date.now();
      }
    }
    const stepsToProbe = probeSteps();
    for (const s of [...stepsToProbe].sort((a, b) => a - b)) {
      for (let a = 0; a < 3; a++) {
        const gi = giAt(a, s);
        if (gi < 0 || act[gi] !== 0) continue;
        let bestIns: { side: number; p: number; r: EvalResult } | null = null;
        for (const side of [1, 2]) {
          for (const p of [25, 50, 75, 100]) {
            act[gi] = side; pct[gi] = p;
            const r = evalFull(act, pct);
            if (bestIns === null || r.score > bestIns.r.score) bestIns = { side, p, r };
          }
        }
        act[gi] = 0; pct[gi] = 0;
        if (bestIns !== null && bestIns.r.score > best.r.score) {
          act[gi] = bestIns.side; pct[gi] = bestIns.p;
          best = { act: new Int8Array(act), pct: new Int16Array(pct), r: bestIns.r };
          improved = true; lastImprove = Date.now();
        }
      }
    }
    if (!improved) break;
    if (Date.now() - lastImprove > 3_600_000) { log(`  [${tag}] sweep time-box stop`); break; }
    if (Date.now() - t0 > 600_000) { log(`  [${tag}] sweep 10-min cap stop`); break; }
  }
  log(`  [${tag}] sweep final: ${describe(best.r)}`);
  return best;
}

// ---------------------------------------------------------------------------
// Mode: lns — optimize15's sliding-window LNS, generalized to an
// arbitrary seed schedule (acceptance always on full fastEval).
// ---------------------------------------------------------------------------

const PCT_GRID = [20, 30, 40, 50, 60, 70, 80, 90, 100];

interface Win { start: number; end: number; ddContrib: bigint }

function buildWindows(act: Int8Array, pct: Int16Array): Win[] {
  evalFull(act, pct);
  const curve = _lastCurve;
  const ddAt: bigint[] = new Array(curve.length).fill(0n);
  let peak = 0n;
  for (let j = 0; j < curve.length; j++) {
    if (curve[j] > peak) peak = curve[j];
    ddAt[j] = ((peak - curve[j]) * 1_000_000n) / peak;
  }
  const contrib = (start: number, end: number): bigint => {
    let m = 0n;
    for (let j = start + 1; j <= Math.min(curve.length - 1, end + 2); j++) if (ddAt[j] > m) m = ddAt[j];
    return m;
  };
  const map = new Map<string, Win>();
  const add = (start: number, end: number): void => {
    const s = Math.max(0, start), e = Math.min(NSTEPS - 1, end);
    const key = `${s}:${e}`;
    if (!map.has(key)) map.set(key, { start: s, end: e, ddContrib: contrib(s, e) });
  };
  for (const gi of decisionGis(act)) {
    const s = stepOfGi(gi);
    add(s - 2, s + 1);
  }
  for (const w of ddWindows(act, pct, 6)) {
    const peakStep = w.peakIdx - 1, troughStep = w.troughIdx - 1;
    add(peakStep - 3, peakStep);
    add(troughStep - 3, troughStep);
    add(peakStep - 1, troughStep);
  }
  return [...map.values()].sort((a, b) =>
    b.ddContrib > a.ddContrib ? 1 : b.ddContrib < a.ddContrib ? -1 : a.start - b.start);
}

function lnsFrom(seedAct: Int8Array, seedPct: Int16Array, tag: string, randSamples = 1500): Best {
  const t0 = Date.now();
  let lastImprove = Date.now();
  const act = new Int8Array(seedAct);
  const pct = new Int16Array(seedPct);
  let best: Best = { act: new Int8Array(act), pct: new Int16Array(pct), r: evalFull(act, pct) };
  log(`  [${tag}] lns start: ${describe(best.r)}`);

  for (let pass = 1; pass <= 25; pass++) {
    const windows = buildWindows(act, pct);
    let passImproved = false;
    for (const w of windows) {
      const gis: number[] = [];
      for (let s = w.start; s <= w.end; s++) {
        for (let a = 0; a < 3; a++) { const gi = giAt(a, s); if (gi >= 0) gis.push(gi); }
      }
      const prefix = replayPrefix(act, pct, w.start);
      const baseSuffix = suffixEval(prefix, act, pct, w.start);
      if (baseSuffix.score !== best.r.score) continue; // mismatch guard (proven identical in validate)
      interface Cand { changes: { gi: number; side: number; p: number }[]; r: EvalResult }
      const candAct = new Int8Array(act);
      const candPct = new Int16Array(pct);
      const tryCand = (changes: { gi: number; side: number; p: number }[]): Cand => {
        for (const c of changes) { candAct[c.gi] = c.side; candPct[c.gi] = c.side === 0 ? 0 : c.p; }
        const r = suffixEval(prefix, candAct, candPct, w.start);
        for (const c of changes) { candAct[c.gi] = act[c.gi]; candPct[c.gi] = pct[c.gi]; }
        return { changes, r };
      };
      let winBest: Cand | null = null;
      const consider = (c: Cand): void => {
        if (c.r.score > best.r.score && (winBest === null || c.r.score > winBest.r.score)) winBest = c;
      };
      const singles: Cand[] = [];
      for (const gi of gis) {
        const curSide = act[gi], curPct = pct[gi];
        const options: { side: number; p: number }[] = [];
        if (curSide !== 0) options.push({ side: 0, p: 0 });
        for (const side of [1, 2]) for (const p of PCT_GRID) {
          if (side === curSide && p === curPct) continue;
          options.push({ side, p });
        }
        for (const o of options) {
          const c = tryCand([{ gi, side: o.side, p: o.p }]);
          singles.push(c);
          consider(c);
        }
      }
      const topSingles = singles
        .filter((c) => c.changes.length === 1)
        .sort((a, b) => (b.r.score > a.r.score ? 1 : b.r.score < a.r.score ? -1 : 0))
        .slice(0, 6);
      for (let i = 0; i < topSingles.length; i++) {
        for (let j = i + 1; j < topSingles.length; j++) {
          if (topSingles[i].changes[0].gi === topSingles[j].changes[0].gi) continue;
          consider(tryCand([...topSingles[i].changes, ...topSingles[j].changes]));
        }
      }
      const rnd = mulberry32(91000 + pass * 1000 + w.start * 17 + w.end);
      for (let i = 0; i < randSamples; i++) {
        const k = 1 + Math.floor(rnd() * 4);
        const picked = new Set<number>();
        const changes: { gi: number; side: number; p: number }[] = [];
        for (let j = 0; j < k; j++) {
          const gi = gis[Math.floor(rnd() * gis.length)];
          if (picked.has(gi)) continue;
          picked.add(gi);
          if (rnd() < 0.25) changes.push({ gi, side: 0, p: 0 });
          else changes.push({ gi, side: rnd() < 0.5 ? 1 : 2, p: 20 + Math.floor(rnd() * 81) });
        }
        if (changes.length > 0) consider(tryCand(changes));
      }
      if (winBest !== null) {
        const wb: Cand = winBest;
        for (const c of wb.changes) { act[c.gi] = c.side; pct[c.gi] = c.side === 0 ? 0 : c.p; }
        const confirm = evalFull(act, pct);
        if (confirm.score > best.r.score && confirm.score === wb.r.score) {
          best = { act: new Int8Array(act), pct: new Int16Array(pct), r: confirm };
          passImproved = true; lastImprove = Date.now();
        } else {
          const orig = listToDec(decToList(best.act, best.pct));
          act.set(orig.act); pct.set(orig.pct);
        }
      }
    }
    log(`  [${tag}] lns pass ${pass} done: ${describe(best.r)} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
    if (!passImproved) break;
    if (Date.now() - lastImprove > 3_600_000) { log(`  [${tag}] lns time-box stop`); break; }
    if (Date.now() - t0 > 900_000) { log(`  [${tag}] lns 15-min cap stop`); break; }
  }
  log(`  [${tag}] lns final: ${describe(best.r)}`);
  return best;
}

// ---------------------------------------------------------------------------
// Mode: topk — K-best DP enumeration, true scoring, basin selection,
// per-basin polish (sweep + LNS).
// ---------------------------------------------------------------------------

const FINAL_LO = 1.4365;
const FINAL_HI = 1.437272;

function topkCmd(K: number): void {
  logPath = `${repoDir}/rounds/r15-topk.log`;
  writeFileSync(logPath, "");
  const t0 = Date.now();
  log(`round 15 topk: K=${K} per (layer,state); final window [${FINAL_LO}, ${FINAL_HI}]`);
  log(`incumbent: score=${btcString(INCUMBENT_SCORE)} final=${btcString(1_437_152_633_099n)} ddPpm=5312 | rank1=${btcString(RANK1_SCORE)}`);

  // 1) enumerate
  const paths = kbestDP(K);
  log(`enumerated ${paths.length} complete DP paths (terminal candidates) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  // sanity: the DP top-1 path must reproduce the known foresight bound
  {
    const dec = statesToDec(paths[0].states);
    const r = evalFull(dec.act, dec.pct);
    log(`DP top-1 engine: ${describe(r)} (bound target final=1.437271942784)`);
  }
  const inWindow = paths.filter((p) => {
    const f = Math.exp(p.logVal);
    return f >= FINAL_LO && f <= FINAL_HI;
  });
  log(`paths with DP final in window: ${inWindow.length} (DP top-1 final=${Math.exp(paths[0].logVal).toFixed(12)})`);

  // 2) true-score every in-window path
  interface Scored { states: Int8Array; dpFinal: number; act: Int8Array; pct: Int16Array; r: EvalResult }
  const scored: Scored[] = [];
  for (const p of inWindow) {
    const dec = statesToDec(p.states);
    const r = evalFull(dec.act, dec.pct);
    scored.push({ states: p.states, dpFinal: Math.exp(p.logVal), act: dec.act, pct: dec.pct, r });
  }
  scored.sort((a, b) => (b.r.score > a.r.score ? 1 : b.r.score < a.r.score ? -1 : 0));
  log(`true-scored ${scored.length} paths | evals so far: full=${fullEvals}`);
  if (scored.length > 0) {
    log(`best raw DP path: ${describe(scored[0].r)} dpFinal=${scored[0].dpFinal.toFixed(12)}`);
    const topRaw = scored.slice(0, 10);
    for (let i = 0; i < topRaw.length; i++) log(`  raw #${i + 1}: ${describe(topRaw[i].r)}`);
  }
  const aboveIncRaw = scored.filter((s) => s.r.score > INCUMBENT_SCORE);
  log(`raw DP paths above incumbent: ${aboveIncRaw.length}`);

  // 3) basin selection: greedy by true score, diverse vs incumbent + each other
  const incDec = listToDec(loadScheduleFile(`${repoDir}/rounds/r4-best.json`));
  const incHeld = heldAtOf(incDec.act, incDec.pct);
  const withDist = scored.map((s) => ({ s, dInc: stateDistance(s.states, incHeld), held: s.states }));
  interface Pick { s: Scored; dInc: number }
  const picks: Pick[] = [];
  const tryPick = (minDInc: number, minMutual: number, cap: number): void => {
    for (const w of withDist) {
      if (picks.length >= cap) break;
      if (w.dInc < minDInc) continue;
      if (picks.some((p) => p.s === w.s)) continue;
      let okMutual = true;
      for (const p of picks) if (stateDistance(w.s.states, p.s.states) < minMutual) { okMutual = false; break; }
      if (okMutual) picks.push({ s: w.s, dInc: w.dInc });
    }
  };
  tryPick(40, 30, 20);
  if (picks.length < 10) tryPick(25, 20, 20);
  if (picks.length < 10) tryPick(12, 10, 20);
  if (picks.length < 10) tryPick(0, 0, 10);
  log(`basins selected: ${picks.length}`);
  for (let i = 0; i < picks.length; i++) {
    log(`  basin ${i + 1}: raw ${describe(picks[i].s.r)} distFromIncumbent=${picks[i].dInc} steps`);
  }

  // 4) polish each basin: sweep -> lns
  let overall: Best | null = null;
  let overallTag = "";
  const considerOverall = (b: Best, tag: string): void => {
    if (overall === null || b.r.score > overall.r.score) { overall = b; overallTag = tag; }
  };
  for (const s of aboveIncRaw) considerOverall({ act: s.act, pct: s.pct, r: s.r }, "raw-dp");
  for (let i = 0; i < picks.length; i++) {
    const tag = `basin${i + 1}`;
    const sw = sweepFrom(picks[i].s.act, picks[i].s.pct, tag);
    const ln = lnsFrom(sw.act, sw.pct, tag);
    log(`  [${tag}] polished best: ${describe(ln.r)} | beats incumbent: ${ln.r.score > INCUMBENT_SCORE ? "YES" : "no"} | beats rank1: ${ln.r.score > RANK1_SCORE ? "YES" : "no"}`);
    considerOverall(ln, tag);
    if (ln.r.score > INCUMBENT_SCORE) {
      saveScheduleFile(`${repoDir}/rounds/r15-basin${i + 1}-best.json`, decToList(ln.act, ln.pct));
    }
  }

  // 5) deliverable
  log(`TOTAL: fullEvals=${fullEvals} suffixEvals=${suffixEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  if (overall !== null && overall.r.score > INCUMBENT_SCORE) {
    const o: Best = overall;
    saveScheduleFile(`${repoDir}/rounds/r15-best.json`, decToList(o.act, o.pct));
    log(`RESULT: BEATS INCUMBENT (${overallTag}): ${describe(o.r)} | beats rank1 (${btcString(RANK1_SCORE)}): ${o.r.score > RANK1_SCORE ? "YES" : "no"} -> rounds/r15-best.json`);
  } else if (overall !== null) {
    const o: Best = overall;
    log(`RESULT: NOTHING beats the incumbent. Best candidate (${overallTag}): ${describe(o.r)} vs incumbent ${btcString(INCUMBENT_SCORE)}`);
  } else {
    log("RESULT: no candidates at all (empty enumeration window)");
  }
}

// ---------------------------------------------------------------------------
// Mode: sweepall — round 16. Replicates round 15's enumeration +
// selection verbatim, asserts the 10 picks against r15-topk.log, then
// polishes the remaining in-window paths (expect 102) with the same
// sweep -> LNS pipeline and per-basin budget round 15 used.
// ---------------------------------------------------------------------------

// Round 15's logged picks (rounds/r15-topk.log, "basins selected"),
// as (score, finalBtc, ddPpm) pico triples, in selection order.
const R15_PICKS: { score: bigint; finalBtc: bigint; ddPpm: bigint }[] = [
  { score: 1_429_189_935_310n, finalBtc: 1_437_271_942_784n, ddPpm: 5623n },
  { score: 1_427_209_979_345n, finalBtc: 1_436_541_750_215n, ddPpm: 6495n },
  { score: 1_429_175_506_902n, finalBtc: 1_437_257_432_784n, ddPpm: 5623n },
  { score: 1_429_138_865_983n, finalBtc: 1_437_220_584_663n, ddPpm: 5623n },
  { score: 1_429_124_438_090n, finalBtc: 1_437_206_075_181n, ddPpm: 5623n },
  { score: 1_429_101_006_329n, finalBtc: 1_436_733_623_194n, ddPpm: 5312n },
  { score: 1_429_086_578_818n, finalBtc: 1_436_719_118_627n, ddPpm: 5312n },
  { score: 1_429_069_477_308n, finalBtc: 1_437_150_803_598n, ddPpm: 5623n },
  { score: 1_429_055_050_116n, finalBtc: 1_437_136_294_821n, ddPpm: 5623n },
  { score: 1_429_049_940_181n, finalBtc: 1_436_682_284_309n, ddPpm: 5312n },
];

const HIGH_FINAL = 1_437_200_000_000n; // engine final >= 1.4372

function sweepallCmd(K: number): void {
  logPath = `${repoDir}/rounds/r16-sweep-all.log`;
  writeFileSync(logPath, "");
  const t0 = Date.now();
  log(`round 16 sweepall: K=${K} per (layer,state); final window [${FINAL_LO}, ${FINAL_HI}]`);
  log(`incumbent: score=${btcString(INCUMBENT_SCORE)} final=${btcString(1_437_152_633_099n)} ddPpm=5312 | rank1=${btcString(RANK1_SCORE)}`);

  // 1) enumerate (identical to round 15)
  const paths = kbestDP(K);
  log(`enumerated ${paths.length} complete DP paths (terminal candidates) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  {
    const dec = statesToDec(paths[0].states);
    const r = evalFull(dec.act, dec.pct);
    log(`DP top-1 engine: ${describe(r)} (bound target final=1.437271942784)`);
  }
  const inWindow = paths.filter((p) => {
    const f = Math.exp(p.logVal);
    return f >= FINAL_LO && f <= FINAL_HI;
  });
  log(`paths with DP final in window: ${inWindow.length} (DP top-1 final=${Math.exp(paths[0].logVal).toFixed(12)})`);

  // 2) true-score every in-window path (identical to round 15)
  interface Scored16 { states: Int8Array; dpFinal: number; act: Int8Array; pct: Int16Array; r: EvalResult }
  const scored: Scored16[] = [];
  for (const p of inWindow) {
    const dec = statesToDec(p.states);
    const r = evalFull(dec.act, dec.pct);
    scored.push({ states: p.states, dpFinal: Math.exp(p.logVal), act: dec.act, pct: dec.pct, r });
  }
  scored.sort((a, b) => (b.r.score > a.r.score ? 1 : b.r.score < a.r.score ? -1 : 0));
  log(`true-scored ${scored.length} paths | evals so far: full=${fullEvals}`);
  const aboveIncRaw = scored.filter((s) => s.r.score > INCUMBENT_SCORE);
  log(`raw DP paths above incumbent: ${aboveIncRaw.length}`);

  // 3) replicate round 15's basin selection verbatim, then assert it
  const incDec = listToDec(loadScheduleFile(`${repoDir}/rounds/r4-best.json`));
  const incHeld = heldAtOf(incDec.act, incDec.pct);
  const withDist = scored.map((s) => ({ s, dInc: stateDistance(s.states, incHeld), held: s.states }));
  interface Pick16 { s: Scored16; dInc: number }
  const picks: Pick16[] = [];
  const tryPick = (minDInc: number, minMutual: number, cap: number): void => {
    for (const w of withDist) {
      if (picks.length >= cap) break;
      if (w.dInc < minDInc) continue;
      if (picks.some((p) => p.s === w.s)) continue;
      let okMutual = true;
      for (const p of picks) if (stateDistance(w.s.states, p.s.states) < minMutual) { okMutual = false; break; }
      if (okMutual) picks.push({ s: w.s, dInc: w.dInc });
    }
  };
  tryPick(40, 30, 20);
  if (picks.length < 10) tryPick(25, 20, 20);
  if (picks.length < 10) tryPick(12, 10, 20);
  if (picks.length < 10) tryPick(0, 0, 10);
  log(`selection replicated: ${picks.length} picks`);
  let selectionOk = picks.length === R15_PICKS.length;
  for (let i = 0; i < picks.length; i++) {
    const exp = R15_PICKS[i];
    const got = picks[i].s.r;
    const match = exp !== undefined && got.score === exp.score && got.finalBtc === exp.finalBtc && got.ddPpm === exp.ddPpm;
    if (!match) selectionOk = false;
    log(`  pick ${i + 1}: raw ${describe(got)} distFromIncumbent=${picks[i].dInc} steps | matches r15 log: ${match ? "yes" : "NO"}`);
  }
  if (!selectionOk) {
    log("SELECTION MISMATCH vs round 15 — aborting before any polish (the remaining-set identity is not proven)");
    return;
  }
  const pickedSet = new Set<Scored16>(picks.map((p) => p.s));
  const remaining = scored.filter((s) => !pickedSet.has(s));
  log(`remaining paths to polish: ${remaining.length} (expect 102)`);
  if (remaining.length !== 102) {
    log(`WARNING: remaining count ${remaining.length} != 102 — proceeding with the full remaining set anyway`);
  }

  // 4) polish every remaining seed: sweep -> LNS (round 15 machinery)
  interface SeedResult {
    tag: string; scoredRank: number; raw: EvalResult; dpFinal: number;
    peakIdx: number; troughIdx: number; winDd: bigint; outsideZone: boolean; highFinal: boolean;
    polished: EvalResult;
  }
  const results: SeedResult[] = [];
  let overall: Best | null = null;
  let overallTag = "";
  const considerOverall = (b: Best, tag: string): void => {
    if (overall === null || b.r.score > overall.r.score) { overall = b; overallTag = tag; }
  };
  for (const s of aboveIncRaw) considerOverall({ act: s.act, pct: s.pct, r: s.r }, "raw-dp");

  for (let i = 0; i < remaining.length; i++) {
    const s = remaining[i];
    const tag = `seed${i + 1}`;
    const scoredRank = scored.indexOf(s) + 1;
    const wins = ddWindows(s.act, s.pct, 1);
    const w0 = wins.length > 0 ? wins[0] : { peakIdx: 0, troughIdx: 0, ddPpm: 0n };
    // The structural dip from round 7 lives at curve idx 240 -> 242.
    const outsideZone = !(w0.peakIdx <= 242 && w0.troughIdx >= 240);
    const highFinal = s.r.finalBtc >= HIGH_FINAL;
    log(`[${tag}] (scored rank ${scoredRank}/${scored.length}) raw: ${describe(s.r)} dpFinal=${s.dpFinal.toFixed(12)} | worst DD window: curve ${w0.peakIdx} -> ${w0.troughIdx} (steps ${w0.peakIdx - 1} -> ${w0.troughIdx - 1}) ddPpm=${w0.ddPpm} | final>=1.4372: ${highFinal ? "YES" : "no"} | dip outside 240-242: ${outsideZone ? "YES" : "no"}`);
    const sw = sweepFrom(s.act, s.pct, tag);
    const ln = lnsFrom(sw.act, sw.pct, tag);
    log(`  [${tag}] polished best: ${describe(ln.r)} | beats incumbent: ${ln.r.score > INCUMBENT_SCORE ? "YES" : "no"} | beats rank1: ${ln.r.score > RANK1_SCORE ? "YES" : "no"}`);
    results.push({
      tag, scoredRank, raw: s.r, dpFinal: s.dpFinal,
      peakIdx: w0.peakIdx, troughIdx: w0.troughIdx, winDd: w0.ddPpm, outsideZone, highFinal,
      polished: ln.r,
    });
    considerOverall(ln, tag);
    if (ln.r.score > INCUMBENT_SCORE) {
      saveScheduleFile(`${repoDir}/rounds/r16-${tag}-best.json`, decToList(ln.act, ln.pct));
      log(`  [${tag}] beats incumbent — schedule saved to rounds/r16-${tag}-best.json`);
    }
    log(`  [${tag}] progress: ${i + 1}/${remaining.length} seeds polished | elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }

  // 5) summary + deliverable
  log(`TOTAL: fullEvals=${fullEvals} suffixEvals=${suffixEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  log(`seeds polished: ${results.length}/${remaining.length}`);
  if (results.length > 0) {
    const bestPolished = results.reduce((a, b) => (b.polished.score > a.polished.score ? b : a));
    log(`best polished among the ${results.length}: [${bestPolished.tag}] ${describe(bestPolished.polished)} (raw was ${describe(bestPolished.raw)})`);
    const bestFinalSeed = results.reduce((a, b) => (b.raw.finalBtc > a.raw.finalBtc ? b : a));
    log(`best raw-final seed among the ${results.length}: [${bestFinalSeed.tag}] raw ${describe(bestFinalSeed.raw)} -> polished ${describe(bestFinalSeed.polished)}`);
    const hf = results.filter((x) => x.highFinal);
    log(`seeds with raw final >= 1.4372: ${hf.length}`);
    for (const x of hf) {
      log(`  high-final [${x.tag}] raw ${describe(x.raw)} worst window curve ${x.peakIdx} -> ${x.troughIdx} (outside 240-242: ${x.outsideZone ? "YES" : "no"}) -> polished ${describe(x.polished)}`);
    }
    if (hf.length > 0) {
      const hfBest = hf.reduce((a, b) => (b.polished.score > a.polished.score ? b : a));
      log(`best polished among high-final seeds: [${hfBest.tag}] ${describe(hfBest.polished)}`);
    }
    const oz = results.filter((x) => x.outsideZone);
    log(`seeds whose worst dip is outside 240-242: ${oz.length}`);
    if (oz.length > 0) {
      const ozBest = oz.reduce((a, b) => (b.polished.score > a.polished.score ? b : a));
      log(`best polished among outside-240-242 seeds: [${ozBest.tag}] ${describe(ozBest.polished)} (raw ${describe(ozBest.raw)}, window curve ${ozBest.peakIdx} -> ${ozBest.troughIdx})`);
    }
    const hfOz = results.filter((x) => x.highFinal && x.outsideZone);
    log(`seeds matching Bro's profile (final >= 1.4372 AND worst dip outside 240-242): ${hfOz.length}`);
    for (const x of hfOz) {
      log(`  profile [${x.tag}] raw ${describe(x.raw)} window curve ${x.peakIdx} -> ${x.troughIdx} -> polished ${describe(x.polished)}`);
    }
  }
  if (overall !== null && overall.r.score > INCUMBENT_SCORE) {
    const o: Best = overall;
    saveScheduleFile(`${repoDir}/rounds/r16-best.json`, decToList(o.act, o.pct));
    log(`RESULT: BEATS INCUMBENT (${overallTag}): ${describe(o.r)} | beats rank1 (${btcString(RANK1_SCORE)}): ${o.r.score > RANK1_SCORE ? "YES" : "no"} -> rounds/r16-best.json`);
  } else if (overall !== null) {
    const o: Best = overall;
    log(`RESULT: NOTHING beats the incumbent. Best candidate (${overallTag}): ${describe(o.r)} vs incumbent ${btcString(INCUMBENT_SCORE)}`);
  } else {
    log("RESULT: no candidates at all (empty enumeration window)");
  }
}

// ---------------------------------------------------------------------------

const cmd = process.argv[2] ?? "validate";
if (cmd === "validate") {
  process.exit(validate() ? 0 : 1);
} else if (cmd === "topk") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  const K = Number(process.argv[3] ?? "1000");
  topkCmd(K);
} else if (cmd === "sweepall") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  const K = Number(process.argv[3] ?? "5000");
  sweepallCmd(K);
} else {
  console.log(`unknown command ${cmd}`);
  process.exit(1);
}
