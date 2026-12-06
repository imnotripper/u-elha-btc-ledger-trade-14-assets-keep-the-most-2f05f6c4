// optimize15.ts — BTC Ledger boost optimizer, round 14 (dev tool).
//
// LOCAL search around the incumbent ONLY. Rounds 5-13 proved the
// incumbent's basin is fully explored globally (>150M candidates:
// annealing, GA, beams incl. A* with backward-DP values, corridor
// objectives, DD caps). This round tries the two remaining LOCAL move
// classes, both anchored on the incumbent schedule (rounds/r4-best.json
// == strategy.ts, score 1.429517790255, final 1.437152633099, DD 5312
// ppm, 64 trades):
//
//   sweep — fine pct coordinate sweep: every integer pct 20..99 on each
//           of the 64 active trades, steepest-improvement per trade,
//           repeated passes to convergence; plus single-insertion
//           probes on steps near the trades and near the DD-peak
//           windows.
//   lns   — sliding-window LNS: windows of 3-4 steps around each
//           transaction point and around the DD peak/trough steps.
//           A prefix-state cache (replayPrefix) + exact suffix
//           evaluator (suffixEval) screen variants cheaply; every
//           acceptance is confirmed with the full fastEval. Variants:
//           all single-slot changes (hold / side / pct grid), pairs of
//           the best singles, and seeded random multi-slot samples.
//
// The evaluator is copied verbatim from optimize11.ts (its fastEval
// reproduces the kit engine to the pico: validate() 3/3 on the
// reference schedules + 15/15 differential test vs kit grade-local).
// Acceptance is ALWAYS on the true kit score (fastEval().score) —
// no corridor/floor penalty objective anywhere in this file.
// Every candidate order keeps pct in 20..100 (the kit's parseDecision
// treats anything outside as a HOLD).
//
// Usage:
//   node optimize15.ts validate
//   node optimize15.ts sweep
//   node optimize15.ts lns
//   node optimize15.ts all        (validate -> sweep -> lns)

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
// Shared search scaffolding: per-mode log + best-schedule tracking.
// ---------------------------------------------------------------------------

let logPath = "";
function log(line: string): void {
  console.log(line);
  if (logPath) appendFileSync(logPath, line + "\n");
}

interface Best {
  act: Int8Array; pct: Int16Array; r: EvalResult;
}

function maybeWriteR14(best: Best): void {
  if (best.r.score > INCUMBENT_SCORE) {
    saveScheduleFile(`${repoDir}/rounds/r14-best.json`, decToList(best.act, best.pct));
    log(`  >> rounds/r14-best.json updated: ${describe(best.r)}`);
  }
}

// ---------------------------------------------------------------------------
// Mode: sweep — fine pct coordinate sweep + local insertion probes.
// ---------------------------------------------------------------------------

function sweepCmd(): boolean {
  logPath = `${repoDir}/rounds/r14-sweep.log`;
  writeFileSync(logPath, "");
  const t0 = Date.now();
  let lastImprove = Date.now();
  const startFile = process.env.R14_START ?? `${repoDir}/rounds/r4-best.json`;
  const start = listToDec(loadScheduleFile(startFile));
  const act = new Int8Array(start.act);
  const pct = new Int16Array(start.pct);
  let best: Best = { act: new Int8Array(act), pct: new Int16Array(pct), r: evalFull(act, pct) };
  log(`sweep start (from ${startFile.split("/").pop()}): ${describe(best.r)} (incumbent ${btcString(INCUMBENT_SCORE)}, target >= ${btcString(TARGET_SCORE)})`);

  // Insertion-probe steps: +-5 steps around every trade + the DD windows.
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
    // (a) pct coordinate sweep over the active trades, in time order.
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
        log(`  pass ${pass}: trade step=${stepOfGi(gi)} ${ASSETS[cAsset[gi]]} ${act[gi] === 1 ? "buy" : "sell"} pct ${curPct}->${bestPct}: ${describe(bestR)}`);
        maybeWriteR14(best);
      }
    }
    // (b) single-insertion probes near trades / DD windows.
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
          log(`  pass ${pass}: INSERT step=${s} ${ASSETS[a]} ${bestIns.side === 1 ? "buy" : "sell"} pct=${bestIns.p}: ${describe(bestIns.r)}`);
          maybeWriteR14(best);
        }
      }
    }
    log(`  pass ${pass} done: ${describe(best.r)} fullEvals=${fullEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
    if (!improved) { log(`sweep converged after pass ${pass} (no improvement in a full pass)`); break; }
    if (Date.now() - lastImprove > 3_600_000) { log("sweep time-box: >60 min without improvement — stopping after this pass"); break; }
  }
  saveScheduleFile(`${repoDir}/rounds/r14-sweep-best.json`, decToList(best.act, best.pct));
  log(`sweep final: ${describe(best.r)} | beats incumbent: ${best.r.score > INCUMBENT_SCORE ? "YES" : "no"} | fullEvals=${fullEvals} suffixEvals=${suffixEvals}`);
  return best.r.score > INCUMBENT_SCORE;
}

// ---------------------------------------------------------------------------
// Mode: lns — sliding-window large-neighborhood search around the
// incumbent's transaction points and DD peak/trough steps.
// ---------------------------------------------------------------------------

const PCT_GRID = [20, 30, 40, 50, 60, 70, 80, 90, 100];

interface Win { start: number; end: number; ddContrib: bigint }

function buildWindows(act: Int8Array, pct: Int16Array): Win[] {
  evalFull(act, pct);
  const curve = _lastCurve;
  // local DD (ppm) at curve idx j, against the running peak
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
    add(peakStep - 1, troughStep); // whole worst window when it is short
  }
  return [...map.values()].sort((a, b) =>
    b.ddContrib > a.ddContrib ? 1 : b.ddContrib < a.ddContrib ? -1 : a.start - b.start);
}

function lnsCmd(): boolean {
  logPath = `${repoDir}/rounds/r14-lns.log`;
  writeFileSync(logPath, "");
  const t0 = Date.now();
  let lastImprove = Date.now();
  // Start from the sweep's converged best when it exists, else incumbent.
  const sweepBestPath = `${repoDir}/rounds/r14-sweep-best.json`;
  const startPath = process.env.R14_START ?? (existsSync(sweepBestPath) ? sweepBestPath : `${repoDir}/rounds/r4-best.json`);
  const start = listToDec(loadScheduleFile(startPath));
  const act = new Int8Array(start.act);
  const pct = new Int16Array(start.pct);
  let best: Best = { act: new Int8Array(act), pct: new Int16Array(pct), r: evalFull(act, pct) };
  log(`lns start (from ${startPath.split("/").pop()}): ${describe(best.r)} (incumbent ${btcString(INCUMBENT_SCORE)}, target >= ${btcString(TARGET_SCORE)})`);

  for (let pass = 1; pass <= 25; pass++) {
    const windows = buildWindows(act, pct);
    let passImproved = false;
    log(`  pass ${pass}: ${windows.length} windows`);
    for (const w of windows) {
      // Snapshot the window's slots + the prefix state at its start.
      const gis: number[] = [];
      for (let s = w.start; s <= w.end; s++) {
        for (let a = 0; a < 3; a++) { const gi = giAt(a, s); if (gi >= 0) gis.push(gi); }
      }
      const prefix = replayPrefix(act, pct, w.start);
      const baseSuffix = suffixEval(prefix, act, pct, w.start);
      if (baseSuffix.score !== best.r.score) {
        log(`  !! suffix/base mismatch in window ${w.start}-${w.end}: suffix=${btcString(baseSuffix.score)} full=${btcString(best.r.score)} — skipping window`);
        continue;
      }
      // Candidate = list of (gi, side, pct); side 0 = hold.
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
      // (a) all single-slot changes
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
      // (b) pairs of the six most promising single changes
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
      // (c) seeded random multi-slot samples
      const rnd = mulberry32(91000 + pass * 1000 + w.start * 17 + w.end);
      for (let i = 0; i < 3000; i++) {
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
      // Accept the window's best variant only on a full exact re-eval.
      if (winBest !== null) {
        const wb: Cand = winBest;
        for (const c of wb.changes) { act[c.gi] = c.side; pct[c.gi] = c.side === 0 ? 0 : c.p; }
        const confirm = evalFull(act, pct);
        if (confirm.score > best.r.score && confirm.score === wb.r.score) {
          best = { act: new Int8Array(act), pct: new Int16Array(pct), r: confirm };
          passImproved = true; lastImprove = Date.now();
          const desc = wb.changes.map((c) => `step${stepOfGi(c.gi)}/${ASSETS[cAsset[c.gi]]}=${c.side === 0 ? "hold" : (c.side === 1 ? "buy" : "sell") + c.p}`).join(" ");
          log(`  pass ${pass} window ${w.start}-${w.end} (ddContrib=${w.ddContrib}): ${desc} -> ${describe(confirm)}`);
          maybeWriteR14(best);
        } else {
          // revert
          const orig = listToDec(decToList(best.act, best.pct));
          act.set(orig.act); pct.set(orig.pct);
          log(`  pass ${pass} window ${w.start}-${w.end}: screened improvement did NOT confirm on full eval (screened=${btcString(wb.r.score)} full=${btcString(confirm.score)}) — reverted`);
        }
      }
    }
    log(`  pass ${pass} done: ${describe(best.r)} fullEvals=${fullEvals} suffixEvals=${suffixEvals} elapsed=${((Date.now() - t0) / 1000).toFixed(0)}s`);
    if (!passImproved) { log(`lns converged after pass ${pass} (no window improved in a full pass)`); break; }
    if (Date.now() - lastImprove > 3_600_000) { log("lns time-box: >60 min without improvement — stopping after this pass"); break; }
  }
  saveScheduleFile(`${repoDir}/rounds/r14-lns-best.json`, decToList(best.act, best.pct));
  log(`lns final: ${describe(best.r)} | beats incumbent: ${best.r.score > INCUMBENT_SCORE ? "YES" : "no"} | fullEvals=${fullEvals} suffixEvals=${suffixEvals}`);
  return best.r.score > INCUMBENT_SCORE;
}

// ---------------------------------------------------------------------------

const cmd = process.argv[2] ?? "validate";
if (cmd === "validate") {
  process.exit(validate() ? 0 : 1);
} else if (cmd === "sweep") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  sweepCmd();
} else if (cmd === "lns") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  lnsCmd();
} else if (cmd === "all") {
  if (!validate()) { console.log("validation failed — refusing to search"); process.exit(1); }
  sweepCmd();
  fullEvals = 0; suffixEvals = 0;
  lnsCmd();
} else {
  console.log(`unknown command ${cmd}`);
  process.exit(1);
}
