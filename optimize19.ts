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
// optimize19.ts — ROUND 18 (Bro's order 2026-12-06 15:40 WIB, from a
// fresh external analysis). The engine above is optimize17.ts verbatim
// (fastEval / SimState / suffix evaluator / validate() — differentially
// proven against the kit engine; validate() must pass before any mode
// below trusts a number).
//
// AUDIT (main agent, confirmed in `verify` below): the incumbent has 64
// orders — 52 at pct=100 and 12 PARTIAL (RAY sells 70/45/70/22/90/64/50,
// RAY buys 78+22 split re-entry, ETH sells 70/25/64) — so the incumbent
// is NOT a full-switch schedule; that is exactly why it beats all 112
// polished full-switch DP paths by +0.000121. Rank 1 (1.429528558583)
// is held by TWO entrants to 12 decimals — the signature of a
// deterministic exact solver. The leaders' presumed method: an exact
// DD-constrained DP. That is Attack A.
//
// ATTACK A (`dp`): exact BigInt Pareto DP over engine states. Layer =
// step; state = full SimState (cash, quantities, pending orders,
// running peak + worst-drawdown fold) at a step boundary. Grouping key
// = (material holding asset, 5% equity-fraction bucket, pending shape).
// Within a key, strictly dominated states are pruned (componentwise
// holdings >=, pending spends/qtys >=, worst-ratio >=, running peak <=);
// survivors are capped per key and per layer by a score proxy. Actions
// per step (one-asset model): hold; enter/add/trim/exit on the grid;
// full switch (sell 100 + buy); partial rotation (sell p1 + buy p2,
// p2 in {50,100}). Any state whose running floored DD exceeds the cap
// is hard-pruned. Accounting is the exact engine transition (simulate)
// — BigInt pico end to end, no float anywhere in the accounting; float
// is used ONLY for frontier ranking proxies and the old float DP is
// not touched.
//
// ATTACK B (`anneal`): global partial-sizing annealing OUTSIDE the
// frozen dip window (decision steps 226..258 frozen; mutable steps
// 0..225 and 259..286), with single mutations, insertions, and
// NON-ADJACENT PAIR moves (two distant trades changed together).
// Hard constraint: ddPpm <= 5312. Screened with checkpointed suffix
// evaluation (checkpoints every 24 steps, invalidated on acceptance);
// the best is always re-confirmed with a full fastEval.
// ---------------------------------------------------------------------------

const TARGET_FINAL = 1_437_162_400_000n; // rank-1 implied final if DD = 5312
const DUST = 1_000_000n; // 1e-6 BTC: below this a position is dust

// ---------------------------------------------------------------------------
// verify: holdings-shape audit of the incumbent + fastEval benchmark.
// ---------------------------------------------------------------------------

function stateEquityOf(st: SimState): bigint {
  let e = st.btc;
  for (let a = 0; a < 3; a++) if (st.qty[a] > 0n && st.latest[a] !== null) e += value(st.qty[a], st.latest[a]!);
  return e;
}

function verifyCmd(): void {
  const dec = listToDec(loadIncumbent());
  const st = freshState();
  const thresholds = [1n, 1_000_000n, 100_000_000n];
  const overCount = [0, 0, 0]; // steps where >= 2 assets exceed threshold
  let maxSecond = 0n; let maxSecondStep = -1;
  let maxSecond1e6 = 0n; let maxSecond1e6Step = -1;
  const twoMaterialSteps: string[] = [];
  for (let s = 0; s < NSTEPS; s++) {
    simulate(st, dec.act, dec.pct, s, s + 1);
    const vals = [0, 1, 2].map((a) => (st.qty[a] > 0n && st.latest[a] !== null ? value(st.qty[a], st.latest[a]!) : 0n));
    const sorted = [...vals].sort((x, y) => (y > x ? 1 : y < x ? -1 : 0));
    if (sorted[1] > maxSecond) { maxSecond = sorted[1]; maxSecondStep = s; }
    if (sorted[1] > 1_000_000n && sorted[1] > maxSecond1e6) { maxSecond1e6 = sorted[1]; maxSecond1e6Step = s; }
    for (let ti = 0; ti < thresholds.length; ti++) {
      if (vals.filter((v) => v > thresholds[ti]).length >= 2) overCount[ti] += 1;
    }
    if (vals.filter((v) => v > 1_000_000n).length >= 2) {
      twoMaterialSteps.push(`step ${s}: ETH=${btcString(vals[0])} SOL=${btcString(vals[1])} RAY=${btcString(vals[2])}`);
    }
  }
  console.log(`incumbent holdings shape over ${NSTEPS} step boundaries:`);
  console.log(`  steps with >=2 assets > 1 pico:        ${overCount[0]}`);
  console.log(`  steps with >=2 assets > 1e-6 BTC:      ${overCount[1]}`);
  console.log(`  steps with >=2 assets > 1e-4 BTC:      ${overCount[2]}`);
  console.log(`  max second-asset value: ${btcString(maxSecond)} BTC (after step ${maxSecondStep})`);
  console.log(`  max second-asset value above 1e-6: ${btcString(maxSecond1e6)} BTC (after step ${maxSecond1e6Step})`);
  for (const line of twoMaterialSteps.slice(0, 12)) console.log(`  two-material: ${line}`);
  const t0 = Date.now();
  const N = 200;
  for (let i = 0; i < N; i++) fastEval(dec.act, dec.pct);
  console.log(`  fastEval benchmark: ${((Date.now() - t0) / N).toFixed(3)} ms/eval`);
}

// ---------------------------------------------------------------------------
// ATTACK A — exact constrained-DD Pareto DP.
// ---------------------------------------------------------------------------

interface HistNode { parent: number; dec: number[] }
const histPool: HistNode[] = [{ parent: -1, dec: [] }];

interface DPState {
  st: SimState;
  hist: number;
  eq: bigint;
  proxy: number;
}

function flooredDd(st: SimState): bigint {
  if (st.worstPeak === 0n) return 0n;
  return ((st.worstPeak - st.worstE) * 1_000_000n) / st.worstPeak;
}

function dpKey(st: SimState, eq: bigint): string {
  let held = -1;
  let heldVal = 0n;
  for (let a = 0; a < 3; a++) {
    const v = st.qty[a] > 0n && st.latest[a] !== null ? value(st.qty[a], st.latest[a]!) : 0n;
    if (v > heldVal) { heldVal = v; held = a; }
  }
  let bucket = 0;
  if (heldVal <= DUST || eq === 0n) held = -1;
  else bucket = Math.min(20, Number((heldVal * 20n) / eq));
  let pend = "";
  for (let i = 0; i < st.pA.length; i++) pend += `${st.pA[i]}${st.pSide[i]},`;
  return `${held}|${bucket}|${pend}`;
}

function dpDominates(x: SimState, y: SimState): boolean {
  if (x.btc < y.btc) return false;
  for (let a = 0; a < 3; a++) if (x.qty[a] < y.qty[a]) return false;
  if (x.pA.length !== y.pA.length) return false;
  for (let i = 0; i < x.pA.length; i++) {
    if (x.pA[i] !== y.pA[i] || x.pSide[i] !== y.pSide[i]) return false;
    if (x.pSide[i] === 1) { if (x.pSpend[i] < y.pSpend[i]) return false; }
    else if (x.pQty[i] < y.pQty[i]) return false;
  }
  if (x.worstE * y.worstPeak < y.worstE * x.worstPeak) return false;
  if (x.peak > y.peak) return false;
  return true;
}

function dpProxy(st: SimState, eq: bigint): number {
  const ratio = Number(st.worstE) / Number(st.worstPeak);
  return (Number(eq) / 1e12) * ratio;
}

// Post-fill holdings at step s (what the fills at s's opens leave),
// used only to shape the action menu.
function postFillHoldings(st: SimState, s: number): { btc: bigint; qty: [bigint, bigint, bigint] } {
  let btc = st.btc;
  const qty: [bigint, bigint, bigint] = [st.qty[0], st.qty[1], st.qty[2]];
  const opens = stepOpenA[s];
  for (let i = 0; i < st.pA.length; i++) {
    const a = st.pA[i];
    const open = opens[a];
    if (open === null) continue;
    if (st.pSide[i] === 1) {
      const got = (afterFee(st.pSpend[i]) * UNIT) / open;
      if (got > 0n) { btc -= st.pSpend[i]; qty[a] += got; }
    } else {
      btc += afterFee(value(st.pQty[i], open));
      qty[a] -= st.pQty[i];
    }
  }
  return { btc, qty };
}

type DPAction = { a: number; act: 1 | 2; pct: number }[];

// Set by dpRun on very wide layers: drops the partial-rotation actions
// (the widest menu chunk) for that layer to bound candidate memory.
let DP_NO_ROT = false;

function genActions(st: SimState, s: number, grid: number[]): DPAction[] {
  const { qty } = postFillHoldings(st, s);
  const heldList: number[] = [];
  for (let a = 0; a < 3; a++) {
    const px = st.latest[a] ?? stepOpenA[s][a];
    const v = qty[a] > 0n && px !== null ? value(qty[a], px) : 0n;
    if (v > DUST) heldList.push(a);
  }
  const out: DPAction[] = [[]];
  if (heldList.length === 0) {
    for (let a = 0; a < 3; a++) for (const p of grid) out.push([{ a, act: 1, pct: p }]);
    return out;
  }
  for (const h of heldList) {
    for (const p of grid) out.push([{ a: h, act: 2, pct: p }]);
    for (const p of grid) out.push([{ a: h, act: 1, pct: p }]);
    for (let b = 0; b < 3; b++) {
      if (b === h) continue;
      for (const p of grid) out.push([{ a: h, act: 2, pct: 100 }, { a: b, act: 1, pct: p }]);
      if (DP_NO_ROT) continue;
      for (const p1 of grid) for (const p2 of [50, 100]) {
        if (p1 === 100 && p2 === 100) continue; // same as full switch
        out.push([{ a: h, act: 2, pct: p1 }, { a: b, act: 1, pct: p2 }]);
      }
    }
  }
  // Two-asset post-fill states: allow paired exits (sell both in one
  // step) — the incumbent itself does this (e.g. ETH 64 + SOL 100).
  if (heldList.length >= 2) {
    for (const h1 of heldList) for (const h2 of heldList) {
      if (h2 === h1) continue;
      for (const p of grid) {
        out.push([{ a: h1, act: 2, pct: p }, { a: h2, act: 2, pct: 100 }]);
        if (p !== 100) out.push([{ a: h1, act: 2, pct: 100 }, { a: h2, act: 2, pct: p }]);
      }
    }
  }
  return out;
}

const dpAct = new Int8Array(NC);
const dpPct = new Int16Array(NC);

function dpTransition(st: SimState, s: number, action: DPAction, cap: bigint): SimState | null {
  const off = stepOff[s];
  const cnt = stepCnt[s];
  for (const o of action) {
    const gi = giAt(o.a, s);
    if (gi < 0) return null;
    dpAct[gi] = o.act;
    dpPct[gi] = o.pct;
  }
  const nst = cloneState(st);
  simulate(nst, dpAct, dpPct, s, s + 1);
  for (let k = 0; k < cnt; k++) { dpAct[off + k] = 0; dpPct[off + k] = 0; }
  if (flooredDd(nst) > cap) return null;
  return nst;
}

function terminalScore(st: SimState): { score: bigint; finalBtc: bigint; ddPpm: bigint } {
  let finalBtc = st.btc;
  let fees = 0n;
  for (let a = 0; a < 3; a++) {
    if (st.qty[a] > 0n && st.latest[a] !== null) {
      const gross = value(st.qty[a], st.latest[a]!);
      fees += gross - afterFee(gross);
      finalBtc += afterFee(gross);
    }
  }
  void fees;
  let peak = st.peak, worstE = st.worstE, worstPeak = st.worstPeak;
  if (finalBtc > peak) peak = finalBtc;
  if (finalBtc * worstPeak < worstE * peak) { worstE = finalBtc; worstPeak = peak; }
  return {
    score: (finalBtc * worstE) / worstPeak,
    finalBtc,
    ddPpm: ((worstPeak - worstE) * 1_000_000n) / worstPeak,
  };
}

interface DpResult {
  bestScore: bigint; bestFinal: bigint; bestDd: bigint; bestHist: number;
  layersKept: number[]; totalTrans: number; totalCand: number; totalTrunc: number;
}

function dpRun(capPpm: number, grid: number[], frontierCap: number, layerCap: number, budgetMs: number): DpResult {
  const cap = BigInt(capPpm);
  const t0 = Date.now();
  let layer: DPState[] = [{ st: freshState(), hist: 0, eq: START_BTC, proxy: 1 }];
  const layersKept: number[] = [1];
  let totalTrans = 0;
  let totalCand = 0;
  let totalTrunc = 0;
  for (let s = 0; s < NSTEPS; s++) {
    DP_NO_ROT = layer.length > 1500;
    const byKey = new Map<string, DPState[]>();
    for (const parent of layer) {
      const actions = genActions(parent.st, s, grid);
      for (const action of actions) {
        totalTrans += 1;
        const nst = dpTransition(parent.st, s, action, cap);
        if (nst === null) continue;
        const eq = stateEquityOf(nst);
        const cand: DPState = {
          st: nst, hist: -1, eq, proxy: dpProxy(nst, eq),
          // temporary fields for reconstruction, packed below
          ...( { _parentHist: parent.hist, _action: action } as object ),
        } as DPState;
        (cand as unknown as { _parentHist: number })._parentHist = parent.hist;
        (cand as unknown as { _action: DPAction })._action = action;
        const key = dpKey(nst, eq);
        const arr = byKey.get(key);
        if (arr) arr.push(cand); else byKey.set(key, [cand]);
      }
    }
    // Pareto filter + caps per key. Candidates are proxy-sorted first
    // (strong states enter the keep list early, which maximises
    // dominance pruning); a per-key pre-truncation bounds the O(n*k)
    // dominance cost on very wide keys (counted + logged, beam-style).
    let next: DPState[] = [];
    for (const arr of byKey.values()) {
      totalCand += arr.length;
      arr.sort((x, y) => y.proxy - x.proxy);
      if (arr.length > 1500) { totalTrunc += arr.length - 1500; arr.length = 1500; }
      const keep: DPState[] = [];
      for (const c of arr) {
        let dominated = false;
        for (const k of keep) if (dpDominates(k.st, c.st)) { dominated = true; break; }
        if (dominated) continue;
        for (let i = keep.length - 1; i >= 0; i--) if (dpDominates(c.st, keep[i].st)) keep.splice(i, 1);
        keep.push(c);
      }
      if (keep.length > frontierCap) {
        keep.sort((x, y) => y.proxy - x.proxy);
        keep.length = frontierCap;
      }
      next.push(...keep);
    }
    if (next.length > layerCap) {
      const bestPerKey = new Map<string, DPState>();
      for (const c of next) {
        const key = dpKey(c.st, c.eq);
        const cur = bestPerKey.get(key);
        if (!cur || c.proxy > cur.proxy) bestPerKey.set(key, c);
      }
      const rest = next.filter((c) => bestPerKey.get(dpKey(c.st, c.eq)) !== c);
      rest.sort((x, y) => y.proxy - x.proxy);
      next = [...bestPerKey.values(), ...rest.slice(0, Math.max(0, layerCap - bestPerKey.size))];
    }
    // Assign history nodes to survivors.
    for (const c of next) {
      const ph = (c as unknown as { _parentHist: number })._parentHist;
      const act = (c as unknown as { _action: DPAction })._action;
      const dec = act.map((o) => (o.a * 4 + o.act) * 128 + o.pct);
      c.hist = histPool.length;
      histPool.push({ parent: ph, dec });
      delete (c as unknown as { _parentHist?: number })._parentHist;
      delete (c as unknown as { _action?: DPAction })._action;
    }
    layer = next;
    layersKept.push(layer.length);
    if (s % 24 === 0 || s === NSTEPS - 1) {
      const rss = Math.round(process.memoryUsage().rss / 1048576);
      log(`  dp cap=${capPpm} step ${s}: kept=${layer.length} keys=${byKey.size} trans=${totalTrans} cand=${totalCand} histPool=${histPool.length} rss=${rss}MB elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
    }
    if (Date.now() - t0 > budgetMs) {
      log(`  dp cap=${capPpm}: BUDGET EXCEEDED at step ${s} — aborting this cap run`);
      return { bestScore: -1n, bestFinal: 0n, bestDd: 0n, bestHist: -1, layersKept, totalTrans, totalCand, totalTrunc };
    }
    if (layer.length === 0) {
      log(`  dp cap=${capPpm}: frontier DIED at step ${s} (all paths pruned)`);
      return { bestScore: 0n, bestFinal: 0n, bestDd: 0n, bestHist: -1, layersKept, totalTrans, totalCand, totalTrunc };
    }
  }
  let bestScore = -1n, bestFinal = 0n, bestDd = 0n, bestHist = -1;
  for (const c of layer) {
    const t = terminalScore(c.st);
    if (t.score > bestScore) { bestScore = t.score; bestFinal = t.finalBtc; bestDd = t.ddPpm; bestHist = c.hist; }
  }
  return { bestScore, bestFinal, bestDd, bestHist, layersKept, totalTrans, totalCand, totalTrunc };
}

function reconstruct(hist: number): { act: Int8Array; pct: Int16Array } {
  const chain: number[][] = [];
  let h = hist;
  while (h > 0) {
    chain.push(histPool[h].dec);
    h = histPool[h].parent;
  }
  chain.reverse(); // chain[i] = decisions at step i
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  for (let s = 0; s < chain.length; s++) {
    for (const code of chain[s]) {
      const p = code % 128;
      const rest = (code - p) / 128;
      const ac = rest % 4;
      const a = (rest - ac) / 4;
      const gi = giAt(a, s);
      if (gi >= 0) { act[gi] = ac; pct[gi] = p; }
    }
  }
  return { act, pct };
}

function emitStrategyFile(list: GDecision[], path: string): void {
  const src = readFileSync(`${repoDir}/strategy.ts`, "utf8");
  const rows = list.map((d) => `  [${d.t}, "${ASSETS[d.a]}", "${d.act}", ${d.pct}],`).join("\n");
  const out = src.replace(/const SCHEDULE[^=]*= \[[\s\S]*?\];/, `const SCHEDULE: ReadonlyArray<readonly [number, string, "buy" | "sell", number]> = [\n${rows}\n];`);
  writeFileSync(path, out);
}

function dpCmd(): void {
  const capPpm = Number(process.argv[3] ?? "5312");
  const gridStep = Number(process.argv[4] ?? "10");
  const frontierCap = Number(process.argv[5] ?? "24");
  const layerCap = Number(process.argv[6] ?? "6000");
  const minutes = Number(process.argv[7] ?? "30");
  const grid: number[] = [];
  for (let p = 20; p <= 100; p += gridStep) grid.push(p);
  if (gridStep <= 5) {
    for (const extra of [22, 64, 78]) if (!grid.includes(extra)) grid.push(extra);
    grid.sort((a, b) => a - b);
  }
  log(`ATTACK A: exact constrained-DD Pareto DP — cap=${capPpm}ppm grid=${grid.join("/")} frontierCap=${frontierCap} layerCap=${layerCap} budget=${minutes}min`);
  const r = dpRun(capPpm, grid, frontierCap, layerCap, minutes * 60000);
  log(`  transitions=${r.totalTrans} candidates=${r.totalCand} preTrunc=${r.totalTrunc} layers kept: first=${r.layersKept[0]} mid=${r.layersKept[Math.floor(r.layersKept.length / 2)]} last=${r.layersKept[r.layersKept.length - 1]} max=${Math.max(...r.layersKept)}`);
  if (r.bestHist < 0) { log(`  cap=${capPpm}: no complete path`); return; }
  log(`  cap=${capPpm} BEST: score=${btcString(r.bestScore)} final=${btcString(r.bestFinal)} ddPpm=${r.bestDd}`);
  if (r.bestScore === RANK1_SCORE) log(`  *** EXACT RANK-1 REPRODUCTION: score == 1.429528558583 ***`);
  const rec = reconstruct(r.bestHist);
  const chk = evalFull(rec.act, rec.pct);
  log(`  reconstructed schedule check via fastEval: ${describe(chk)}`);
  if (chk.score !== r.bestScore) log(`  WARNING: reconstruction mismatch (dp=${btcString(r.bestScore)} fastEval=${btcString(chk.score)})`);
  const list = decToList(rec.act, rec.pct);
  saveScheduleFile(`${repoDir}/rounds/r18-dp-cap${capPpm}.json`, list);
  log(`  saved rounds/r18-dp-cap${capPpm}.json (${list.length} decisions)`);
  if (chk.score > INCUMBENT_SCORE) {
    saveScheduleFile(`${repoDir}/rounds/r18-best.json`, list);
    emitStrategyFile(list, `${repoDir}/rounds/r18-best-strategy.ts`);
    log(`  *** ABOVE INCUMBENT — saved rounds/r18-best.json + rounds/r18-best-strategy.ts (grade-local confirmation required)`);
  }
}

// ---------------------------------------------------------------------------
// ATTACK B — global partial-sizing annealing outside the dip window.
// Mutable decision steps: 0..225 and 259..286 (226..258 frozen).
// ---------------------------------------------------------------------------

const SEG_A: [number, number] = [0, 225];
const SEG_B: [number, number] = [259, 286];
const CP_STEP = 24;

function inSeg(s: number): boolean {
  return (s >= SEG_A[0] && s <= SEG_A[1]) || (s >= SEG_B[0] && s <= SEG_B[1]);
}

function annealCmd(): void {
  const minutes = Number(process.argv[3] ?? "20");
  const seedArg = process.argv[4] ?? "incumbent";
  const rngSeed = Number(process.argv[5] ?? "1801");
  const rnd = mulberry32(rngSeed);
  const seedList = seedArg === "incumbent" ? loadIncumbent() : loadScheduleFile(seedArg);
  const seedDec = listToDec(seedList);
  let act = new Int8Array(seedDec.act);
  let pct = new Int16Array(seedDec.pct);
  let cur = evalFull(act, pct);
  log(`ATTACK B: anneal seed=${seedArg} rng=${rngSeed} start ${describe(cur)}`);
  if (cur.ddPpm > 5312n) { log("  seed violates DD<=5312 — abort"); return; }

  // Checkpoints of the CURRENT schedule.
  const cpIdx: number[] = [];
  for (let cp = 0; cp <= NSTEPS; cp += CP_STEP) cpIdx.push(cp);
  let cpStates: SimState[] = cpIdx.map((cp) => replayPrefix(act, pct, cp));
  const refreshCheckpoints = (fromStep: number): void => {
    for (let i = 0; i < cpIdx.length; i++) {
      if (cpIdx[i] > fromStep) cpStates[i] = replayPrefix(act, pct, cpIdx[i]);
    }
  };
  const evalFrom = (a2: Int8Array, p2: Int16Array, earliest: number): EvalResult => {
    let ci = 0;
    for (let i = 0; i < cpIdx.length; i++) if (cpIdx[i] <= earliest) ci = i;
    return suffixEval(cpStates[ci], a2, p2, cpIdx[ci]);
  };

  let bestAct = new Int8Array(act), bestPct = new Int16Array(pct), best = cur;
  const deadline = Date.now() + minutes * 60000;
  const T0 = 3.0e7, T1 = 8.0e4; // pico
  let iters = 0, accepted = 0, pairMoves = 0;
  const segGis: number[] = [];
  for (let gi = 0; gi < NC; gi++) if (inSeg(stepOfGi(gi))) segGis.push(gi);
  const gridVals: number[] = [];
  for (let p = 20; p <= 100; p += 5) gridVals.push(p);

  const oneMutation = (a2: Int8Array, p2: Int16Array): number => {
    // returns the step mutated
    const roll = rnd();
    if (roll < 0.55) {
      // mutate an existing decision in-segment
      const gis = decisionGis(a2).filter((gi) => inSeg(stepOfGi(gi)));
      if (gis.length === 0) return -1;
      const gi = gis[Math.floor(rnd() * gis.length)];
      const kind = rnd();
      if (kind < 0.55) {
        let np = p2[gi] + (Math.floor(rnd() * 9) - 4) * 5;
        np = Math.max(20, Math.min(100, np));
        if (np === p2[gi]) np = gridVals[Math.floor(rnd() * gridVals.length)];
        p2[gi] = np;
      } else if (kind < 0.75) {
        a2[gi] = a2[gi] === 1 ? 2 : 1;
      } else if (kind < 0.9) {
        a2[gi] = 0; p2[gi] = 0;
      } else {
        // shift the decision one step earlier/later (same asset)
        const s = stepOfGi(gi);
        const ns = s + (rnd() < 0.5 ? -1 : 1);
        if (inSeg(ns)) {
          const ngi = giAt(cAsset[gi], ns);
          if (ngi >= 0 && a2[ngi] === 0) { a2[ngi] = a2[gi]; p2[ngi] = p2[gi]; a2[gi] = 0; p2[gi] = 0; return ns; }
        }
        p2[gi] = gridVals[Math.floor(rnd() * gridVals.length)];
      }
      return stepOfGi(gi);
    }
    // insert a fresh order at a free in-segment candle
    for (let tries = 0; tries < 12; tries++) {
      const gi = segGis[Math.floor(rnd() * segGis.length)];
      if (a2[gi] !== 0) continue;
      a2[gi] = rnd() < 0.5 ? 1 : 2;
      p2[gi] = gridVals[Math.floor(rnd() * gridVals.length)];
      return stepOfGi(gi);
    }
    return -1;
  };

  while (Date.now() < deadline) {
    iters += 1;
    const frac = 1 - (deadline - Date.now()) / (minutes * 60000);
    const T = T0 * Math.pow(T1 / T0, frac);
    const a2 = new Int8Array(act), p2 = new Int16Array(pct);
    const isPair = rnd() < 0.35;
    let earliest = Number.MAX_SAFE_INTEGER;
    if (isPair) {
      // two distant mutations: one in [0,178], one in [243,286], both mutable
      pairMoves += 1;
      const savedAct = new Int8Array(a2), savedPct = new Int16Array(p2);
      // mutation 1 constrained early, mutation 2 constrained late:
      const gisEarly = decisionGis(a2).filter((gi) => { const s = stepOfGi(gi); return s <= 178 && inSeg(s); });
      const gisLate = decisionGis(a2).filter((gi) => { const s = stepOfGi(gi); return s >= 243 && inSeg(s); });
      let ok = false;
      if (gisEarly.length > 0 && gisLate.length > 0) {
        const g1 = gisEarly[Math.floor(rnd() * gisEarly.length)];
        const g2 = gisLate[Math.floor(rnd() * gisLate.length)];
        p2[g1] = Math.max(20, Math.min(100, p2[g1] + (Math.floor(rnd() * 9) - 4) * 5));
        p2[g2] = Math.max(20, Math.min(100, p2[g2] + (Math.floor(rnd() * 9) - 4) * 5));
        earliest = Math.min(stepOfGi(g1), stepOfGi(g2));
        ok = true;
      }
      if (!ok) { a2.set(savedAct); p2.set(savedPct); const s1 = oneMutation(a2, p2); if (s1 >= 0) earliest = s1; }
    } else {
      const s1 = oneMutation(a2, p2);
      if (s1 >= 0) earliest = s1;
    }
    if (earliest === Number.MAX_SAFE_INTEGER) continue;
    const r = evalFrom(a2, p2, earliest);
    if (r.ddPpm > 5312n) continue;
    const delta = Number(r.score - cur.score);
    if (delta >= 0 || rnd() < Math.exp(delta / T)) {
      act = a2; pct = p2; cur = r; accepted += 1;
      refreshCheckpoints(earliest);
      if (r.score > best.score) {
        const chk = evalFull(act, pct);
        if (chk.score === r.score && chk.ddPpm <= 5312n) {
          best = chk; bestAct = new Int8Array(act); bestPct = new Int16Array(pct);
          log(`  anneal new best @iter ${iters}: ${describe(best)}`);
          if (best.score === RANK1_SCORE) log(`  *** EXACT RANK-1 REPRODUCTION via annealing ***`);
        }
      }
    }
    if (iters % 50000 === 0) {
      log(`  anneal iter=${iters} accepted=${accepted} pairs=${pairMoves} cur=${btcString(cur.score)} best=${btcString(best.score)} T=${T.toExponential(1)}`);
    }
  }
  log(`  anneal done: iters=${iters} accepted=${accepted} pairMoves=${pairMoves} best=${describe(best)}`);
  // Greedy finisher: single-mutation hill climb in-segment.
  act = new Int8Array(bestAct); pct = new Int16Array(bestPct); cur = best;
  cpStates = cpIdx.map((cp) => replayPrefix(act, pct, cp));
  let improved = true;
  let passes = 0;
  while (improved && Date.now() < deadline + 120000 && passes < 6) {
    improved = false;
    passes += 1;
    const gis = decisionGis(act).filter((gi) => inSeg(stepOfGi(gi)));
    for (const gi of gis) {
      for (const np of gridVals) {
        if (np === pct[gi]) continue;
        const old = pct[gi];
        pct[gi] = np;
        const r = evalFrom(act, pct, stepOfGi(gi));
        if (r.ddPpm <= 5312n && r.score > cur.score) {
          cur = r; improved = true;
          refreshCheckpoints(stepOfGi(gi));
        } else pct[gi] = old;
      }
    }
    log(`  hillclimb pass ${passes}: best=${describe(cur)}`);
  }
  const finalChk = evalFull(act, pct);
  log(`  anneal+hillclimb FINAL: ${describe(finalChk)} (full-eval confirmed)`);
  if (finalChk.score > INCUMBENT_SCORE) {
    const list = decToList(act, pct);
    saveScheduleFile(`${repoDir}/rounds/r18-best.json`, list);
    emitStrategyFile(list, `${repoDir}/rounds/r18-best-strategy.ts`);
    log(`  *** ABOVE INCUMBENT — saved rounds/r18-best.json + rounds/r18-best-strategy.ts (grade-local confirmation required)`);
  }
  if (finalChk.score === RANK1_SCORE) log(`  *** EXACT RANK-1 REPRODUCTION: score == 1.429528558583 ***`);
}

// ---------------------------------------------------------------------------

const cmd18 = process.argv[2] ?? "validate";
if (cmd18 === "validate") {
  validate();
} else if (cmd18 === "verify") {
  if (!validate()) { console.log("VALIDATION FAILED — abort"); process.exit(1); }
  verifyCmd();
} else if (cmd18 === "cleanbest") {
  if (!validate()) { console.log("VALIDATION FAILED — abort"); process.exit(1); }
  logPath = `${repoDir}/rounds/r18.log`;
  cleanbestCmd();
} else if (cmd18 === "dpdiag") {
  if (!validate()) { console.log("VALIDATION FAILED — abort"); process.exit(1); }
  logPath = `${repoDir}/rounds/r18.log`;
  dpdiagCmd();
} else if (cmd18 === "dp") {
  if (!validate()) { console.log("VALIDATION FAILED — abort"); process.exit(1); }
  logPath = `${repoDir}/rounds/r18.log`;
  dpCmd();
} else if (cmd18 === "anneal") {
  if (!validate()) { console.log("VALIDATION FAILED — abort"); process.exit(1); }
  logPath = `${repoDir}/rounds/r18.log`;
  annealCmd();
} else {
  console.log("usage: node optimize19.ts [validate|verify|dp <cap> <gridStep> <frontierCap> <layerCap> <minutes>|anneal <minutes> <seed> <rngSeed>]");
}

// ---------------------------------------------------------------------------
// dpdiag: trace the incumbent's exact boundary states through the DP
// layer machinery and find the first layer where the incumbent's state
// would NOT survive (action not in menu / DD-pruned / dominated by a
// kept state in its key / absent from the kept set).
// ---------------------------------------------------------------------------

function dpdiagCmd(): void {
  const gridStep = Number(process.argv[3] ?? "5");
  const frontierCap = Number(process.argv[4] ?? "40");
  const layerCap = Number(process.argv[5] ?? "3000");
  const grid: number[] = [];
  for (let p = 20; p <= 100; p += gridStep) grid.push(p);
  if (gridStep <= 5) {
    for (const extra of [22, 64, 78]) if (!grid.includes(extra)) grid.push(extra);
    grid.sort((a, b) => a - b);
  }
  const cap = 5312n;
  const incDec = listToDec(loadIncumbent());
  // Incumbent boundary states: incState[s] = state at start of step s.
  const incStates: SimState[] = [];
  {
    const st = freshState();
    incStates.push(cloneState(st));
    for (let s = 0; s < NSTEPS; s++) {
      simulate(st, incDec.act, incDec.pct, s, s + 1);
      incStates.push(cloneState(st));
    }
  }
  let layer: DPState[] = [{ st: freshState(), hist: 0, eq: START_BTC, proxy: 1 }];
  let reported = 0;
  for (let s = 0; s < NSTEPS && reported < 6; s++) {
    DP_NO_ROT = layer.length > 1500;
    const inc = incStates[s];
    const incNext = incStates[s + 1];
    // (a) is the incumbent's step-s action in the menu?
    const incAction: DPAction = [];
    for (let a = 0; a < 3; a++) {
      const gi = giAt(a, s);
      if (gi >= 0 && incDec.act[gi] !== 0) incAction.push({ a, act: incDec.act[gi] as 1 | 2, pct: incDec.pct[gi] });
    }
    const menu = genActions(inc, s, grid);
    const inMenu = menu.some((m) => JSON.stringify(m) === JSON.stringify(incAction));
    if (s === 67) {
      const pf = postFillHoldings(inc, s);
      log(`DEBUG67 boundary: btc=${inc.btc} qty=[${inc.qty.join(",")}] pA=[${inc.pA.join(",")}] pSide=[${inc.pSide.join(",")}] pSpend=[${inc.pSpend.join(",")}] pQty=[${inc.pQty.join(",")}] latest=[${inc.latest.join(",")}]`);
      log(`DEBUG67 postfill: btc=${pf.btc} qty=[${pf.qty.join(",")}] opens=[${stepOpenA[s].join(",")}] menuSize=${menu.length} hasSell70RAY=${menu.some((m) => m.length === 1 && m[0].a === 2 && m[0].act === 2 && m[0].pct === 70)}`);
    }
    // (b) does the DP transition on the incumbent action reproduce incNext?
    let repro = false;
    if (incAction.length > 0) {
      const t = dpTransition(cloneState(inc), s, incAction, cap);
      if (t !== null) {
        repro = t.btc === incNext.btc && t.qty[0] === incNext.qty[0] && t.qty[1] === incNext.qty[1] && t.qty[2] === incNext.qty[2] &&
          t.peak === incNext.peak && t.worstE === incNext.worstE && t.worstPeak === incNext.worstPeak && t.pA.length === incNext.pA.length;
      }
    } else {
      const t = dpTransition(cloneState(inc), s, [], cap);
      repro = t !== null && t.btc === incNext.btc && t.qty[0] === incNext.qty[0] && t.qty[2] === incNext.qty[2];
    }
    // (c) run the normal DP layer expansion, then test survival of incNext.
    const byKey = new Map<string, DPState[]>();
    for (const parent of layer) {
      const actions = genActions(parent.st, s, grid);
      for (const action of actions) {
        const nst = dpTransition(parent.st, s, action, cap);
        if (nst === null) continue;
        const eq = stateEquityOf(nst);
        const cand: DPState = { st: nst, hist: -1, eq, proxy: dpProxy(nst, eq) } as DPState;
        (cand as unknown as { _parentHist: number })._parentHist = parent.hist;
        (cand as unknown as { _action: DPAction })._action = action;
        const key = dpKey(nst, eq);
        const arr = byKey.get(key);
        if (arr) arr.push(cand); else byKey.set(key, [cand]);
      }
    }
    let next: DPState[] = [];
    for (const arr of byKey.values()) {
      arr.sort((x, y) => y.proxy - x.proxy);
      if (arr.length > 1500) arr.length = 1500;
      const keep: DPState[] = [];
      for (const c of arr) {
        let dominated = false;
        for (const k of keep) if (dpDominates(k.st, c.st)) { dominated = true; break; }
        if (dominated) continue;
        for (let i = keep.length - 1; i >= 0; i--) if (dpDominates(c.st, keep[i].st)) keep.splice(i, 1);
        keep.push(c);
      }
      if (keep.length > frontierCap) { keep.sort((x, y) => y.proxy - x.proxy); keep.length = frontierCap; }
      next.push(...keep);
    }
    if (next.length > layerCap) {
      next.sort((x, y) => y.proxy - x.proxy);
      next.length = layerCap;
    }
    for (const c of next) {
      const ph = (c as unknown as { _parentHist: number })._parentHist;
      const act = (c as unknown as { _action: DPAction })._action;
      c.hist = histPool.length;
      histPool.push({ parent: ph, dec: act.map((o) => (o.a * 4 + o.act) * 128 + o.pct) });
    }
    layer = next;
    // Survival test: exact match in kept set?
    const eqNext = stateEquityOf(incNext);
    const incKey = dpKey(incNext, eqNext);
    let exact = false;
    let dominator: DPState | null = null;
    let sameKey = 0;
    for (const c of layer) {
      if (dpKey(c.st, c.eq) !== incKey) continue;
      sameKey += 1;
      if (c.st.btc === incNext.btc && c.st.qty[0] === incNext.qty[0] && c.st.qty[1] === incNext.qty[1] && c.st.qty[2] === incNext.qty[2] &&
          c.st.peak === incNext.peak && c.st.worstE === incNext.worstE) exact = true;
      if (!dominator && dpDominates(c.st, incNext)) dominator = c;
    }
    if (!inMenu || !repro || !exact) {
      reported += 1;
      log(`DIAG step ${s}->${s + 1}: inMenu=${inMenu} repro=${repro} exactSurvivor=${exact} dominatedByKept=${dominator !== null} sameKeyKept=${sameKey} layerSize=${layer.length} incAction=${JSON.stringify(incAction)}`);
      if (dominator) {
        const d = dominator.st;
        log(`   dominator: btc=${btcString(d.btc)} qty=[${d.qty.map((q) => q.toString()).join(",")}] peak=${btcString(d.peak)} worst=${btcString(d.worstE)}/${btcString(d.worstPeak)}`);
        log(`   incumbent: btc=${btcString(incNext.btc)} qty=[${incNext.qty.map((q) => q.toString()).join(",")}] peak=${btcString(incNext.peak)} worst=${btcString(incNext.worstE)}/${btcString(incNext.worstPeak)}`);
      }
    }
  }
  log("DIAG done");
}

// ---------------------------------------------------------------------------
// cleanbest: strip provably inert decisions from rounds/r18-best.json.
// A decision is inert iff removing it leaves EVERY subsequent boundary
// state (btc, qty, pendings, peak, worst fold) byte-identical. Saves
// rounds/r18-best-clean.json + rounds/r18-best-clean-strategy.ts and
// prints the executed-trade diff vs the incumbent.
// ---------------------------------------------------------------------------

function snapshotAll(dec: { act: Int8Array; pct: Int16Array }): SimState[] {
  const st = freshState();
  const snaps: SimState[] = [cloneState(st)];
  for (let s = 0; s < NSTEPS; s++) {
    simulate(st, dec.act, dec.pct, s, s + 1);
    snaps.push(cloneState(st));
  }
  return snaps;
}

function sameState(x: SimState, y: SimState): boolean {
  if (x.btc !== y.btc || x.peak !== y.peak || x.worstE !== y.worstE || x.worstPeak !== y.worstPeak) return false;
  for (let a = 0; a < 3; a++) if (x.qty[a] !== y.qty[a]) return false;
  if (x.pA.length !== y.pA.length) return false;
  for (let i = 0; i < x.pA.length; i++) {
    if (x.pA[i] !== y.pA[i] || x.pSide[i] !== y.pSide[i] || x.pSpend[i] !== y.pSpend[i] || x.pQty[i] !== y.pQty[i]) return false;
  }
  return true;
}

function cleanbestCmd(): void {
  const T_MIN = Math.min(...cT);
  const stepOfGi = (gi: number) => (cT[gi] - T_MIN) / STEP_MS;
  const raw = loadScheduleFile(`${repoDir}/rounds/r18-best.json`);
  const dec = listToDec(raw);
  const before = evalFull(dec.act, dec.pct);
  let snaps = snapshotAll(dec);
  let removed = 0;
  // Iterate decisions in schedule order; test each against the CURRENT
  // (already partially cleaned) trajectory.
  const candIdx: number[] = [];
  for (let gi = 0; gi < NC; gi++) if (dec.act[gi] !== 0) candIdx.push(gi);
  for (const gi of candIdx) {
    if (dec.act[gi] === 0) continue;
    const s = stepOfGi(gi);
    const savedAct = dec.act[gi];
    const savedPct = dec.pct[gi];
    dec.act[gi] = 0;
    dec.pct[gi] = 0;
    // Re-simulate from boundary s and compare all later boundaries.
    const st = cloneState(snaps[s]);
    let identical = true;
    for (let k = s; k < NSTEPS; k++) {
      simulate(st, dec.act, dec.pct, k, k + 1);
      if (!sameState(st, snaps[k + 1])) { identical = false; break; }
    }
    if (identical) {
      removed += 1;
      snaps = snapshotAll(dec);
    } else {
      dec.act[gi] = savedAct;
      dec.pct[gi] = savedPct;
    }
  }
  const cleaned = decToList(dec.act, dec.pct);
  const after = evalFull(dec.act, dec.pct);
  log(`cleanbest: ${raw.length} entries -> ${cleaned.length} entries (${removed} inert removed)`);
  log(`  before: score=${btcString(before.score)} final=${btcString(before.finalBtc)} ddPpm=${before.ddPpm}`);
  log(`  after:  score=${btcString(after.score)} final=${btcString(after.finalBtc)} ddPpm=${after.ddPpm} trades=${after.trades}`);
  if (before.score !== after.score || before.finalBtc !== after.finalBtc || before.ddPpm !== after.ddPpm) {
    log("  *** MISMATCH — cleaned schedule does NOT reproduce; keeping original r18-best.*");
    return;
  }
  saveScheduleFile(`${repoDir}/rounds/r18-best-clean.json`, cleaned);
  emitStrategyFile(cleaned, `${repoDir}/rounds/r18-best-clean-strategy.ts`);
  log("  saved rounds/r18-best-clean.json + rounds/r18-best-clean-strategy.ts");
  // Executed-trade diff vs incumbent.
  const inc = loadIncumbent();
  const key = (e: GDecision) => `${e.t}|${e.a}|${e.act}`;
  const incMap = new Map(inc.map((e) => [key(e), e.pct]));
  const newMap = new Map(cleaned.map((e) => [key(e), e.pct]));
  const fmtT = (t: number) => `step${(t - T_MIN) / STEP_MS}`;
  log("  DIFF vs incumbent (cleaned best):");
  for (const e of cleaned) {
    const k = key(e);
    if (!incMap.has(k)) log(`    + ${fmtT(e.t)} ${ASSETS[e.a]} ${e.act} ${e.pct}`);
    else if (incMap.get(k) !== e.pct) log(`    ~ ${fmtT(e.t)} ${ASSETS[e.a]} ${e.act} ${incMap.get(k)} -> ${e.pct}`);
  }
  for (const e of inc) {
    const k = key(e);
    if (!newMap.has(k)) log(`    - ${fmtT(e.t)} ${ASSETS[e.a]} ${e.act} ${e.pct}`);
  }
}
