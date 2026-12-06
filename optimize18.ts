// optimize18.ts — BTC Ledger boost optimizer, round 17 (dev tool).
//
// ROUND 17 (Bro's direct order, 2026-12-06 14:17 + 14:36 WIB — the
// incumbent slipped to rank 11; "cari cara lagi biar rank 1"):
// rounds 1-16 exhausted the FULL-SWITCH space (DP bound on final =
// 1.437271942784; min DD over all 112 top DP paths = 5312 ppm) and
// proved the incumbent pct-optimal for single-trade changes. Rank 1
// (1.429528558583) implies DD ≈ 5304 ppm — BELOW the full-switch
// floor — so the leader's schedule must use PARTIAL positions, a
// structure never searched as a structure. This file keeps the
// optimize17 engine verbatim (fastEval / suffix evaluator /
// validate(), differentially proven against the kit) and adds a
// structural partial-sizing search around the dip: the incumbent's
// worst DD pair is curve idx 240 -> 242 (equity after steps 239 ->
// 241), where a ~100% RAY position — sold at step 239, re-bought at
// step 240 (fills step 241 open) — is marked at step 241's close.
// Variants: partial exit at step 239, partial/split re-entry at step
// 240 (RAY + ETH/SOL legs), pre-dip trims (steps 232-238), staggered
// top-ups (steps 241-252). Everything outside steps 230-256 is
// frozen to the incumbent. Acceptance is ALWAYS on the true score.
//
// (The round-16 header of optimize17.ts, from which the engine below
// is copied, follows.)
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
//   node optimize18.ts validate
//   node optimize18.ts analyze          (dip anatomy: curve + holdings)
//   node optimize18.ts grid             (structured partial-sizing grid)
//   node optimize18.ts refine [mins]    (hill-climb top grid seeds)
//   node optimize18.ts all              (grid + refine)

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

// ---------------------------------------------------------------------------
// ROUND 17 — structural partial-sizing search around the dip.
//
// Decision-array edit helpers. A variant is the incumbent's decision
// arrays with edits inside steps [WIN_LO, WIN_HI]; everything outside
// is frozen. One decision per (step, asset) candle — an edit replaces
// whatever the incumbent had on that candle.
// ---------------------------------------------------------------------------

const WIN_LO = 230;
const WIN_HI = 256;
const ETH = 0, SOL = 1, RAY = 2;

function setDec(act: Int8Array, pct: Int16Array, step: number, asset: number, a: 0 | 1 | 2, p: number): void {
  const gi = giAt(asset, step);
  if (gi < 0) throw new Error(`no candle asset=${asset} step=${step}`);
  act[gi] = a;
  pct[gi] = p;
}
function getDec(act: Int8Array, pct: Int16Array, step: number, asset: number): { a: number; p: number } {
  const gi = giAt(asset, step);
  return { a: act[gi], p: pct[gi] };
}

const incList = loadIncumbent();
const incDec = listToDec(incList);
const INC_R = fastEval(incDec.act, incDec.pct);

// ---------------------------------------------------------------------------
// analyze: dip anatomy — per-step holdings + curve around the window,
// per-asset returns, and the incumbent's own decisions in the window.
// ---------------------------------------------------------------------------

function analyzeCmd(): void {
  console.log(`incumbent: ${describe(INC_R)}`);
  const wins = ddWindows(incDec.act, incDec.pct, 5);
  for (const w of wins) {
    console.log(`DD window: curve ${w.peakIdx} -> ${w.troughIdx} (after steps ${w.peakIdx - 1} -> ${w.troughIdx - 1}) ddPpm=${w.ddPpm}`);
  }
  console.log("\nincumbent decisions in steps 225..260:");
  for (const d of incList) {
    const s = stepOfGi(giOfTA.get(`${d.t}|${d.a}`)!);
    if (s >= 225 && s <= 260) console.log(`  step ${s} t=${d.t} ${ASSETS[d.a]} ${d.act} ${d.pct}`);
  }
  // Per-step state: replay step by step, print holdings after each step.
  const st = freshState();
  console.log("\nstep | equity | btc% | ETH% | SOL% | RAY% | peak | worstDDppm-so-far");
  for (let s = 0; s < NSTEPS; s++) {
    simulate(st, incDec.act, incDec.pct, s, s + 1);
    if (s < 228 || s > 262) continue;
    let e = st.btc;
    const vals = [0n, 0n, 0n];
    for (let a = 0; a < 3; a++) {
      if (st.qty[a] > 0n && st.latest[a] !== null) { vals[a] = value(st.qty[a], st.latest[a]!); e += vals[a]; }
    }
    const pctOf = (x: bigint): string => (e > 0n ? (Number(x * 10000n / e) / 100).toFixed(1) : "0.0");
    const ddNow = st.peak > 0n ? ((st.peak - st.worstE) * 1000000n) / st.peak : 0n;
    console.log(
      `${s} | ${btcString(e)} | ${pctOf(st.btc)} | ${pctOf(vals[0])} | ${pctOf(vals[1])} | ${pctOf(vals[2])} | ${btcString(st.peak)} | ${ddNow}`,
    );
  }
  // Per-asset returns around the dip: close(s-1)->close(s) and open->close.
  console.log("\nper-asset returns (ppm) steps 236..250: close-to-close | open-to-close");
  for (let s = 236; s <= 250; s++) {
    const parts: string[] = [];
    for (let a = 0; a < 3; a++) {
      const cPrev = stepCloseA[s - 1][a]!, cCur = stepCloseA[s][a]!, oCur = stepOpenA[s][a]!;
      const cc = Number((cCur - cPrev) * 1000000n / cPrev);
      const oc = Number((cCur - oCur) * 1000000n / oCur);
      parts.push(`${ASSETS[a]} ${cc >= 0 ? "+" : ""}${cc} | ${oc >= 0 ? "+" : ""}${oc}`);
    }
    console.log(`  step ${s}: ${parts.join("   ")}`);
  }
  // Curve values around the trough.
  evalFull(incDec.act, incDec.pct);
  console.log("\ncurve idx 236..250 (idx j = equity after step j-1):");
  for (let j = 236; j <= 250; j++) console.log(`  curve[${j}] = ${btcString(_lastCurve[j])}`);
}

// ---------------------------------------------------------------------------
// Grid search. Candidates are tracked in a small top-list; anything
// beating the incumbent is saved to disk immediately.
// ---------------------------------------------------------------------------

interface Cand { act: Int8Array; pct: Int16Array; r: EvalResult; tag: string }
const topCands: Cand[] = [];
const TOP_KEEP = 60;
let gridEvals = 0;

function consider(act: Int8Array, pct: Int16Array, tag: string): EvalResult {
  const r = evalFull(act, pct);
  gridEvals += 1;
  if (r.score > INCUMBENT_SCORE) {
    saveScheduleFile(`${repoDir}/rounds/r17-hit-${gridEvals}.json`, decToList(act, pct));
    log(`  HIT [${tag}] ${describe(r)} -> rounds/r17-hit-${gridEvals}.json`);
  }
  const worst = topCands.length >= TOP_KEEP ? topCands[topCands.length - 1].r.score : -1n;
  if (r.score > worst) {
    topCands.push({ act: new Int8Array(act), pct: new Int16Array(pct), r, tag });
    topCands.sort((x, y) => (y.r.score > x.r.score ? 1 : y.r.score < x.r.score ? -1 : 0));
    if (topCands.length > TOP_KEEP) topCands.pop();
  }
  return r;
}

function variant(edits: [number, number, 0 | 1 | 2, number][]): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(incDec.act);
  const pct = new Int16Array(incDec.pct);
  for (const [s, a, ac, p] of edits) setDec(act, pct, s, a, ac, p);
  return { act, pct };
}

function gridCmd(): void {
  logPath = `${repoDir}/rounds/r17-partial.log`;
  const t0 = Date.now();
  log(`=== ROUND 17 GRID ${new Date().toISOString()} ===`);
  log(`incumbent: ${describe(INC_R)} | target rank1: ${btcString(RANK1_SCORE)}`);
  log(`frozen outside steps ${WIN_LO}..${WIN_HI}`);

  // --- Family B first (cheapest): pre-dip trim, proceeds park in BTC.
  // Incumbent sells RAY 100 @239 and buys 100 @240, so a trim at
  // t0 in 232..238 only changes how much RAY rides steps t0+1..239.
  log("--- Family B: pre-dip trim (park BTC) ---");
  for (let t0 = 232; t0 <= 238; t0++) {
    for (const u of [25, 40, 50, 60, 75, 90]) {
      const v = variant([[t0, RAY, 2, u]]);
      consider(v.act, v.pct, `B trim@${t0} sell${u}`);
    }
  }
  log(`  B done: evals=${gridEvals} best=${topCands.length ? describe(topCands[0].r) : "none"}`);

  // --- Family C: pre-dip trim into a hedge asset for steps t0+1..239,
  // hedge sold @239 (same step as the incumbent RAY exit) or @240.
  log("--- Family C: pre-dip trim into hedge (ETH/SOL) ---");
  for (let t0 = 232; t0 <= 237; t0++) {
    for (const u of [30, 50, 70, 90]) {
      for (const h of [ETH, SOL]) {
        for (const exitStep of [239, 240]) {
          const v = variant([
            [t0, RAY, 2, u],
            [t0 + 1, h, 1, u],
            [exitStep, h, 2, 100],
          ]);
          consider(v.act, v.pct, `C trim@${t0} sell${u} hedge=${ASSETS[h]}@${t0 + 1} exit@${exitStep}`);
        }
      }
    }
  }
  log(`  C done: evals=${gridEvals} best=${topCands.length ? describe(topCands[0].r) : "none"}`);

  // --- Family A stage 1: partial exit @239 x partial/split re-entry
  // @240, no top-up yet.
  log("--- Family A1: exit@239 x re-entry@240 (plain + split) ---");
  const sell239s = [100, 90, 80, 75, 70, 60, 50, 40, 30, 25];
  const buy240s = [100, 95, 90, 85, 80, 75, 70, 65, 60, 55, 50, 45, 40, 35, 30, 25, 20];
  const hedges: { h: number; q: number }[] = [{ h: -1, q: 0 }];
  for (const h of [ETH, SOL]) for (const q of [20, 25, 30, 40, 50, 60]) hedges.push({ h, q });
  for (const s239 of sell239s) {
    for (const b240 of buy240s) {
      for (const { h, q } of hedges) {
        if (h >= 0 && b240 + q > 100) continue;
        const edits: [number, number, 0 | 1 | 2, number][] = [
          [239, RAY, 2, s239],
          [240, RAY, 1, b240],
        ];
        if (h >= 0) edits.push([240, h, 1, q]);
        const v = variant(edits);
        consider(v.act, v.pct, `A1 sell239=${s239} buy240=${b240}${h >= 0 ? ` hedge=${ASSETS[h]}${q}` : ""}`);
      }
    }
  }
  log(`  A1 done: evals=${gridEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  for (let i = 0; i < Math.min(10, topCands.length); i++) {
    log(`    A1 top${i + 1} [${topCands[i].tag}] ${describe(topCands[i].r)}`);
  }

  // --- Family A stage 2: top-up tranches + hedge exits on the best
  // A1 structures. Snapshot the current top list first (consider()
  // mutates it).
  log("--- Family A2: top-ups + hedge exits on A1 leaders ---");
  const seeds = topCands.slice(0, 40).map((c) => ({ act: new Int8Array(c.act), pct: new Int16Array(c.pct), tag: c.tag }));
  const topupSteps = [241, 242, 243, 244, 245, 246, 247, 248, 249];
  const topupPcts = [20, 30, 40, 50, 60, 70, 80, 90, 100];
  for (const seed of seeds) {
    // What does the seed hold as hedge? Detect a non-RAY buy @240.
    const hedgeAssets: number[] = [];
    for (const h of [ETH, SOL]) if (getDec(seed.act, seed.pct, 240, h).a === 1) hedgeAssets.push(h);
    const invested240 = getDec(seed.act, seed.pct, 240, RAY).p + hedgeAssets.reduce((s, h) => s + getDec(seed.act, seed.pct, 240, h).p, 0);
    if (invested240 < 100) {
      for (const t2 of topupSteps) {
        for (const r of topupPcts) {
          const act = new Int8Array(seed.act); const pct = new Int16Array(seed.pct);
          setDec(act, pct, t2, RAY, 1, r);
          consider(act, pct, `${seed.tag} topup@${t2}=${r}`);
        }
      }
    }
    for (const h of hedgeAssets) {
      for (const t3 of [241, 242, 243, 244, 245, 246, 248, 250]) {
        const act = new Int8Array(seed.act); const pct = new Int16Array(seed.pct);
        setDec(act, pct, t3, h, 2, 100);
        consider(act, pct, `${seed.tag} hedgeexit@${t3}`);
      }
    }
  }
  log(`  A2 done: evals=${gridEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  for (let i = 0; i < Math.min(10, topCands.length); i++) {
    log(`    A2 top${i + 1} [${topCands[i].tag}] ${describe(topCands[i].r)}`);
  }

  // Save the grid's best few for the refine stage.
  const keep = topCands.slice(0, 12);
  keep.forEach((c, i) => saveScheduleFile(`${repoDir}/rounds/r17-grid-top${i + 1}.json`, decToList(c.act, c.pct)));
  log(`GRID DONE: evals=${gridEvals} fullEvals=${fullEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  log(`grid best: [${keep[0]?.tag}] ${keep[0] ? describe(keep[0].r) : "none"} | beats incumbent: ${keep[0] && keep[0].r.score > INCUMBENT_SCORE ? "YES" : "no"} | beats rank1: ${keep[0] && keep[0].r.score > RANK1_SCORE ? "YES" : "no"}`);
}

// ---------------------------------------------------------------------------
// Refine: greedy hill-climb over window decisions from the grid's
// best seeds (and the incumbent). Moves: resize pct, shift step,
// delete, and insert a fresh decision on a free (step, asset) candle.
// Acceptance strictly on fastEval score; a move that only adds a
// rejected order never improves the score, so inert edits die here.
// ---------------------------------------------------------------------------

function hillClimb(act0: Int8Array, pct0: Int16Array, tag: string, deadlineMs: number): Cand {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  let r = evalFull(act, pct);
  const deltas = [1, 2, 3, 5, 8, 13, -1, -2, -3, -5, -8, -13];
  let improved = true;
  let passes = 0;
  while (improved && Date.now() < deadlineMs) {
    improved = false;
    passes += 1;
    // Window decision gis, recomputed each pass.
    const gis: number[] = [];
    for (let gi = 0; gi < NC; gi++) {
      if (act[gi] === 0) continue;
      const s = stepOfGi(gi);
      if (s >= WIN_LO - 2 && s <= WIN_HI + 2) gis.push(gi);
    }
    for (const gi of gis) {
      if (Date.now() >= deadlineMs) break;
      const s = stepOfGi(gi);
      const a = cAsset[gi];
      // resize
      for (const d of deltas) {
        const np = pct[gi] + d;
        if (np < 20 || np > 100) continue;
        const old = pct[gi];
        pct[gi] = np;
        const nr = evalFull(act, pct);
        if (nr.score > r.score) { r = nr; improved = true; } else pct[gi] = old;
      }
      // shift -1 / +1 step (target candle must be free)
      for (const ds of [-1, 1]) {
        const tgi = giAt(a, s + ds);
        if (tgi < 0 || act[tgi] !== 0) continue;
        const oa = act[gi], op = pct[gi];
        act[gi] = 0; pct[gi] = 0;
        act[tgi] = oa; pct[tgi] = op;
        const nr = evalFull(act, pct);
        if (nr.score > r.score) { r = nr; improved = true; break; }
        act[tgi] = 0; pct[tgi] = 0;
        act[gi] = oa; pct[gi] = op;
      }
      // delete
      {
        const oa = act[gi], op = pct[gi];
        act[gi] = 0; pct[gi] = 0;
        const nr = evalFull(act, pct);
        if (nr.score > r.score) { r = nr; improved = true; continue; }
        act[gi] = oa; pct[gi] = op;
      }
    }
    // inserts on free candles in the window
    for (let s = WIN_LO; s <= WIN_HI && Date.now() < deadlineMs; s++) {
      for (let a = 0; a < 3; a++) {
        const gi = giAt(a, s);
        if (gi < 0 || act[gi] !== 0) continue;
        for (const ac of [1, 2] as const) {
          for (const p of [25, 40, 50, 60, 75, 90, 100]) {
            act[gi] = ac; pct[gi] = p;
            const nr = evalFull(act, pct);
            if (nr.score > r.score) { r = nr; improved = true; }
            else { act[gi] = 0; pct[gi] = 0; }
            if (act[gi] !== 0) break;
          }
          if (act[gi] !== 0) break;
        }
      }
    }
    log(`  [${tag}] pass ${passes}: ${describe(r)}`);
  }
  return { act, pct, r, tag };
}

function refineCmd(minutes: number): void {
  if (!logPath) logPath = `${repoDir}/rounds/r17-partial.log`;
  const t0 = Date.now();
  const deadline = t0 + minutes * 60_000;
  log(`=== ROUND 17 REFINE ${new Date().toISOString()} (budget ${minutes} min) ===`);
  // Seeds: grid top files (deduped) + incumbent.
  const seeds: { act: Int8Array; pct: Int16Array; tag: string }[] = [];
  const seen = new Set<string>();
  for (let i = 1; i <= 12; i++) {
    const p = [`${repoDir}/rounds/r17-grid2-top${i}.json`, `${repoDir}/rounds/r17-grid-top${i}.json`].find((x) => existsSync(x));
    if (!p) continue;
    const dec = listToDec(loadScheduleFile(p));
    const r = fastEval(dec.act, dec.pct);
    const key = `${r.score}|${r.finalBtc}|${r.trades}`;
    if (seen.has(key)) continue;
    seen.add(key);
    seeds.push({ act: dec.act, pct: dec.pct, tag: `grid-top${i}` });
  }
  seeds.push({ act: new Int8Array(incDec.act), pct: new Int16Array(incDec.pct), tag: "incumbent" });
  log(`refine seeds: ${seeds.map((s) => s.tag).join(", ")}`);
  let best: Cand | null = null;
  const perSeedMs = Math.max(60_000, Math.floor((deadline - Date.now()) / Math.max(1, seeds.length)));
  for (const seed of seeds) {
    if (Date.now() >= deadline) break;
    const c = hillClimb(seed.act, seed.pct, seed.tag, Math.min(deadline, Date.now() + perSeedMs));
    log(`  [${seed.tag}] climbed: ${describe(c.r)} | beats incumbent: ${c.r.score > INCUMBENT_SCORE ? "YES" : "no"} | beats rank1: ${c.r.score > RANK1_SCORE ? "YES" : "no"}`);
    if (c.r.score > INCUMBENT_SCORE) {
      saveScheduleFile(`${repoDir}/rounds/r17-refined-${seed.tag}.json`, decToList(c.act, c.pct));
    }
    if (best === null || c.r.score > best.r.score) best = c;
  }
  if (best !== null) {
    const b: Cand = best;
    log(`REFINE DONE: fullEvals=${fullEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
    log(`refine best [${b.tag}]: ${describe(b.r)} | beats incumbent: ${b.r.score > INCUMBENT_SCORE ? "YES" : "no"} | beats rank1: ${b.r.score > RANK1_SCORE ? "YES" : "no"}`);
    if (b.r.score > INCUMBENT_SCORE) {
      saveScheduleFile(`${repoDir}/rounds/r17-best.json`, decToList(b.act, b.pct));
      log(`saved rounds/r17-best.json`);
    }
  }
}

// ---------------------------------------------------------------------------
// emit: write rounds/r17-best-strategy.ts from rounds/r17-best.json —
// the incumbent strategy.ts with its SCHEDULE block replaced.
// ---------------------------------------------------------------------------

function emitCmd(): void {
  const best = loadScheduleFile(`${repoDir}/rounds/r17-best.json`);
  const src = readFileSync(`${repoDir}/strategy.ts`, "utf8");
  const lines = best.map((d) => `  [${d.t}, "${ASSETS[d.a]}", "${d.act}", ${d.pct}],`);
  const block = `const SCHEDULE: ReadonlyArray<readonly [number, string, "buy" | "sell", number]> = [\n${lines.join("\n")}\n];`;
  const start = src.indexOf("const SCHEDULE:");
  const end = src.indexOf("];", start);
  if (start < 0 || end < 0) throw new Error("SCHEDULE block not found");
  const out = src.slice(0, start) + block + src.slice(end + 2);
  writeFileSync(`${repoDir}/rounds/r17-best-strategy.ts`, out);
  console.log(`wrote rounds/r17-best-strategy.ts with ${best.length} schedule rows`);
}

// ---------------------------------------------------------------------------

const cmd = process.argv[2] ?? "validate";
if (cmd === "validate") {
  process.exit(validate() ? 0 : 1);
} else if (cmd === "analyze") {
  if (!validate()) { console.log("validation failed"); process.exit(1); }
  analyzeCmd();
} else if (cmd === "grid") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  gridCmd();
} else if (cmd === "refine") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  refineCmd(Number(process.argv[3] ?? "45"));
} else if (cmd === "all") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  gridCmd();
  refineCmd(Number(process.argv[3] ?? "45"));
} else if (cmd === "emit") {
  emitCmd();
} else if (cmd === "dd") {
  ddCmd();
} else if (cmd === "grid2") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  grid2Cmd();
} else if (cmd === "anneal") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  // anneal [minutes] [seedJsonPath|-] [label]
  const mins = Number(process.argv[3] ?? "30");
  const sp = process.argv[4] && process.argv[4] !== "-" ? process.argv[4] : null;
  annealCmd(mins, sp, process.argv[5] ?? (sp ? "seed" : "incumbent"), Number(process.argv[6] ?? "1701"));
} else {
  console.log(`unknown command ${cmd}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Round 17, wave 2. Grid learnings (see rounds/r17-partial.log):
// trims shave DD to 5269 but bleed final; splits held too long bleed
// final. Untested: (C2) hedge bought pre-dip and HELD THROUGH the
// trough marking, exiting after; (E) split re-entry with a prompt
// hedge exit AND a RAY rebuy the next step; (X) the full A1 grid
// crossed with topups/exits/rebuys (wave 1 only crossed the top-40).
// Also: the needed gain is only +0.0000108 of score — final gains
// count as much as DD gains.
// ---------------------------------------------------------------------------

function ddCmd(): void {
  console.log("incumbent top DD windows:");
  for (const w of ddWindows(incDec.act, incDec.pct, 8)) {
    console.log(`  curve ${w.peakIdx} -> ${w.troughIdx} (steps ${w.peakIdx - 1} -> ${w.troughIdx - 1}) ddPpm=${w.ddPpm}`);
  }
  const b = variant([[237, RAY, 2, 25]]);
  const br = fastEval(b.act, b.pct);
  console.log(`trim@237 sell25: ${describe(br)}`);
  for (const w of ddWindows(b.act, b.pct, 5)) {
    console.log(`  curve ${w.peakIdx} -> ${w.troughIdx} (steps ${w.peakIdx - 1} -> ${w.troughIdx - 1}) ddPpm=${w.ddPpm}`);
  }
}

function grid2Cmd(): void {
  if (!logPath) logPath = `${repoDir}/rounds/r17-partial.log`;
  const t0 = Date.now();
  log(`=== ROUND 17 GRID2 ${new Date().toISOString()} ===`);

  // --- Family C2: trim into a hedge HELD THROUGH the dip; RAY buy
  // @240 resized to what the RAY sale leaves in BTC; hedge exits at
  // t3 (or never — the incumbent's own later sells may clear it),
  // optional RAY top-up right after the hedge exit.
  log("--- Family C2: hedge held through the dip ---");
  for (let t0s = 235; t0s <= 238; t0s++) {
    for (const u of [20, 30, 40, 50]) {
      for (const h of [ETH, SOL]) {
        for (const b240 of [100 - u, 90 - u, 110 - u]) {
          if (b240 < 20 || b240 > 100) continue;
          for (const t3 of [242, 243, 244, 246, 248, 250, -1]) {
            const edits: [number, number, 0 | 1 | 2, number][] = [
              [t0s, RAY, 2, u],
              [t0s + 1, h, 1, u],
              [240, RAY, 1, b240],
            ];
            if (t3 > 0) edits.push([t3, h, 2, 100]);
            const v = variant(edits);
            consider(v.act, v.pct, `C2 trim@${t0s} sell${u} hedge=${ASSETS[h]} held buy240=${b240} exit@${t3}`);
            if (t3 > 0 && t3 + 1 <= 252) {
              const edits2: [number, number, 0 | 1 | 2, number][] = [...edits, [t3 + 1, RAY, 1, 100]];
              const v2 = variant(edits2);
              consider(v2.act, v2.pct, `C2 trim@${t0s} sell${u} hedge=${ASSETS[h]} held buy240=${b240} exit@${t3} topup@${t3 + 1}`);
            }
          }
        }
      }
    }
  }
  log(`  C2 done: evals=${gridEvals} best=${topCands.length ? describe(topCands[0].r) : "none"}`);

  // --- Family E: split re-entry @240, hedge exit @t3, RAY rebuy
  // @t3+1 sized to the freed share.
  log("--- Family E: split re-entry + hedge exit + RAY rebuy ---");
  for (const b240 of [50, 60, 70, 80, 90]) {
    for (const h of [ETH, SOL]) {
      const q = 100 - b240;
      if (q < 20) continue;
      for (const t3 of [241, 242, 243, 244, 245]) {
        for (const rb of [q, q + 10, 100]) {
          if (rb > 100) continue;
          const v = variant([
            [240, RAY, 1, b240],
            [240, h, 1, q],
            [t3, h, 2, 100],
            [t3 + 1, RAY, 1, rb],
          ]);
          consider(v.act, v.pct, `E buy240 RAY${b240}+${ASSETS[h]}${q} exit@${t3} rebuy@${t3 + 1}=${rb}`);
        }
      }
    }
  }
  log(`  E done: evals=${gridEvals} best=${topCands.length ? describe(topCands[0].r) : "none"}`);

  // --- Family X: the full A1 grid crossed with ONE follow-up move
  // (topup, hedge exit, or hedge exit + rebuy) — wave 1 crossed only
  // its top-40 seeds.
  log("--- Family X: full A1 x follow-ups ---");
  const sell239s = [100, 90, 80, 75, 70, 60, 50, 40, 30, 25];
  const buy240s = [100, 95, 90, 85, 80, 75, 70, 65, 60, 55, 50, 45, 40, 35, 30, 25, 20];
  const hedges: { h: number; q: number }[] = [{ h: -1, q: 0 }];
  for (const h of [ETH, SOL]) for (const q of [20, 25, 30, 40, 50, 60]) hedges.push({ h, q });
  for (const s239 of sell239s) {
    for (const b240 of buy240s) {
      for (const { h, q } of hedges) {
        if (h >= 0 && b240 + q > 100) continue;
        const baseEdits: [number, number, 0 | 1 | 2, number][] = [
          [239, RAY, 2, s239],
          [240, RAY, 1, b240],
        ];
        if (h >= 0) baseEdits.push([240, h, 1, q]);
        // follow-up 1: RAY topup @242 or @243
        for (const t2 of [242, 243]) {
          const v = variant([...baseEdits, [t2, RAY, 1, 100]]);
          consider(v.act, v.pct, `X s239=${s239} b240=${b240}${h >= 0 ? ` h=${ASSETS[h]}${q}` : ""} topup@${t2}`);
        }
        // follow-up 2: hedge exit @242 + RAY rebuy @243
        if (h >= 0) {
          const v = variant([...baseEdits, [242, h, 2, 100], [243, RAY, 1, 100]]);
          consider(v.act, v.pct, `X s239=${s239} b240=${b240} h=${ASSETS[h]}${q} exit@242 rebuy@243`);
        }
      }
    }
  }
  log(`  X done: evals=${gridEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  for (let i = 0; i < Math.min(10, topCands.length); i++) {
    log(`    G2 top${i + 1} [${topCands[i].tag}] ${describe(topCands[i].r)}`);
  }
  const keep = topCands.slice(0, 12);
  keep.forEach((c, i) => saveScheduleFile(`${repoDir}/rounds/r17-grid2-top${i + 1}.json`, decToList(c.act, c.pct)));
  log(`GRID2 DONE: evals=${gridEvals} fullEvals=${fullEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  log(`grid2 best: [${keep[0]?.tag}] ${keep[0] ? describe(keep[0].r) : "none"} | beats incumbent: ${keep[0] && keep[0].r.score > INCUMBENT_SCORE ? "YES" : "no"} | beats rank1: ${keep[0] && keep[0].r.score > RANK1_SCORE ? "YES" : "no"}`);
}

// ---------------------------------------------------------------------------
// Annealing over window decisions, screened with the exact suffix
// evaluator from a cached step-228 prefix (edits never touch steps
// < 228, so the prefix state is invariant). Any new best is confirmed
// with a full fastEval before it is believed or saved.
// ---------------------------------------------------------------------------

function annealCmd(minutes: number, seedPath: string | null, seedLabel: string, rngSeed = 1701): void {
  if (!logPath) logPath = `${repoDir}/rounds/r17-partial.log`;
  const t0 = Date.now();
  const deadline = t0 + minutes * 60_000;
  const baseDec = seedPath ? listToDec(loadScheduleFile(seedPath)) : { act: new Int8Array(incDec.act), pct: new Int16Array(incDec.pct) };
  // Mutations touch steps >= 226 only, so the prefix is cached at 226.
  const prefix = replayPrefix(baseDec.act, baseDec.pct, 226);
  const rnd = mulberry32(rngSeed);
  let act = new Int8Array(baseDec.act);
  let pct = new Int16Array(baseDec.pct);
  let cur = suffixEval(prefix, act, pct, 226);
  let bestAct = new Int8Array(act), bestPct = new Int16Array(pct);
  let best = evalFull(act, pct);
  log(`=== ROUND 17 ANNEAL (${seedLabel}) ${new Date().toISOString()} budget=${minutes}min start=${describe(best)} ===`);
  let iters = 0;
  let accepted = 0;
  const scoreNum = (s: bigint): number => Number(s) / 1e6; // micro-BTC
  while (Date.now() < deadline) {
    const frac = (Date.now() - t0) / (deadline - t0);
    const temp = 25 * Math.pow(0.3 / 25, frac) + 0.2; // 25 -> ~0.3 micro
    // One mutation: 1-3 atomic edits in steps 226..258. Pre-mutation
    // values are kept in a Map (first save per candle wins) so a
    // rejection restores the EXACT prior state.
    const nEdits = 1 + (rnd() < 0.3 ? 1 : 0) + (rnd() < 0.1 ? 1 : 0);
    const saved = new Map<number, [number, number]>();
    const save = (gi: number): void => { if (!saved.has(gi)) saved.set(gi, [act[gi], pct[gi]]); };
    for (let e = 0; e < nEdits; e++) {
      const s = 226 + Math.floor(rnd() * 33); // 226..258
      const a = Math.floor(rnd() * 3);
      const gi = giAt(a, s);
      if (gi < 0) continue;
      save(gi);
      const roll = rnd();
      if (roll < 0.45) {
        // set / resize
        act[gi] = rnd() < 0.5 ? 1 : 2;
        pct[gi] = 20 + Math.floor(rnd() * 81);
      } else if (roll < 0.6) {
        act[gi] = 0; pct[gi] = 0; // delete
      } else if (roll < 0.8 && act[gi] !== 0) {
        // nudge pct
        const d = [1, 2, 3, 5, 8, 13, 20][Math.floor(rnd() * 7)] * (rnd() < 0.5 ? -1 : 1);
        const np = pct[gi] + d;
        if (np >= 20 && np <= 100) pct[gi] = np;
      } else if (act[gi] !== 0) {
        // shift +-1..2 steps
        const ds = [ -2, -1, 1, 2 ][Math.floor(rnd() * 4)];
        const tgi = giAt(a, s + ds);
        if (tgi >= 0 && act[tgi] === 0) {
          save(tgi);
          act[tgi] = act[gi]; pct[tgi] = pct[gi];
          act[gi] = 0; pct[gi] = 0;
        }
      }
    }
    const r = suffixEval(prefix, act, pct, 226);
    iters += 1;
    const delta = scoreNum(r.score) - scoreNum(cur.score);
    if (delta >= 0 || rnd() < Math.exp(delta / temp)) {
      cur = r;
      accepted += 1;
      if (r.score > best.score) {
        const conf = evalFull(act, pct);
        if (conf.score === r.score && conf.score > best.score) {
          best = conf;
          bestAct = new Int8Array(act); bestPct = new Int16Array(pct);
          log(`  anneal new best @${iters}: ${describe(best)} | beats rank1: ${best.score > RANK1_SCORE ? "YES" : "no"}`);
          if (best.score > INCUMBENT_SCORE) {
            saveScheduleFile(`${repoDir}/rounds/r17-anneal-best.json`, decToList(bestAct, bestPct));
          }
        }
      }
    } else {
      for (const [gi, [oa, op]] of saved) { act[gi] = oa; pct[gi] = op; }
    }
    if (iters % 200000 === 0) {
      log(`  anneal iters=${iters} accepted=${accepted} cur=${describe(cur)} best=${describe(best)} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
    }
    // Restart from the best-so-far every 3M iters if the walk has
    // drifted below it — keeps the search orbiting the frontier.
    if (iters % 3000000 === 0 && cur.score < best.score) {
      act = new Int8Array(bestAct); pct = new Int16Array(bestPct);
      cur = suffixEval(prefix, act, pct, 226);
    }
  }
  log(`ANNEAL DONE (${seedLabel}): iters=${iters} accepted=${accepted} suffixEvals=${suffixEvals} fullEvals=${fullEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  log(`anneal best: ${describe(best)} | beats incumbent: ${best.score > INCUMBENT_SCORE ? "YES" : "no"} | beats rank1: ${best.score > RANK1_SCORE ? "YES" : "no"}`);
}
