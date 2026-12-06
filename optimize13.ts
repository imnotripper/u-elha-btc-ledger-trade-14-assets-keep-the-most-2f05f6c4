// optimize13.ts — BTC Ledger Pareto beam search, round 12 angle 2.
//
// Round 12 angle 1 (optimize12.ts: pure true-score GA/annealing, no
// corridor penalty) finished with NO improvement over the incumbent
// 1.429517790255. Angle 2 is a per-step beam search — the first
// per-step construction since the round-2 beamG (which produced the
// 1.4262 lineage everything since descends from). Rounds 3-11 only
// mutated complete schedules; this file builds schedules step by step.
//
// The dataset loading and fastEval sections below are copied VERBATIM
// from optimize12.ts (same file, lines 43-273) — the certified-faithful
// engine replica (pct gate 20..100, 10 bps fees, pending orders fill
// at the NEXT step's open, score = final x (1 - max drawdown)).
// validate() is likewise copied verbatim and is run before any beam.
// The beam's stepwise evaluator (applyFills / applyDecisions) is a
// transliteration of fastEval's per-step loop into an explicit state
// object, so a forced replay of any schedule must reproduce fastEval
// to the pico — see the `force-path` command.
//
// Beam design (rounds/beam-design.md, Bro's rule): retention is a
// Pareto frontier on (equity, worst-DD) computed WITHIN buckets keyed
// by (holdings signature + pending-order signature), with a guaranteed
// minimum slot count per bucket plus a share of the total beam width.
// NEVER one global frontier across positions.
//
// Usage:
//   node optimize13.ts validate
//   node optimize13.ts beam [width=4000] [outPath=rounds/r12-beam-best.json]
//   node optimize13.ts force-path <schedule.json>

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
const DD_CAP_PPM = 5000n;

// Round 10 objective: maximize final balance subject to max drawdown <= 5000 ppm.
// ev() rewrites .score to the capped objective (finalBtc when feasible, 0
// otherwise) and stashes the true kit score in .trueScore. Search code keeps
// comparing .score; reporting and gate checks must use trueScore(r).
const trueScore = (r: EvalResult): bigint => (r as any).trueScore ?? r.score;
const RANK1_SCORE = 1_429_529_000_000n;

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

const _qty = [0n, 0n, 0n];
const _latest: (bigint | null)[] = [null, null, null];
const _curve = new Array<bigint>(NSTEPS + 2);
const _pA = new Int8Array(8);
const _pSide = new Int8Array(8);
const _pSpend = new Array<bigint>(8).fill(0n);
const _pQty = new Array<bigint>(8).fill(0n);
let _lastCurve: bigint[] = [];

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
      // a HOLD on the real engine. Round 10's apparent winner was a
      // phantom built on three sub-20 RAY orders that the old replica
      // filled; with this gate the replica matches the kit engine on
      // every schedule tested, to the pico.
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
  return `score=${btcString(trueScore(r))} final=${btcString(r.finalBtc)} ddPpm=${r.ddPpm} trades=${r.trades} ` +
    `(ETH ${r.perAsset[0]}, SOL ${r.perAsset[1]}, RAY ${r.perAsset[2]}) fees=${btcString(r.fees)} rejected=${r.rejected}`;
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
  const r4 = loadScheduleFile(`${repoDir}/rounds/r4-best.json`);
  const r4Dec = listToDec(r4);
  const r4R = fastEval(r4Dec.act, r4Dec.pct);
  console.log(`rounds/r4-best.json:   ${describe(r4R)} decisions=${r4.length}`);
  console.log(r4R.score === R4_SCORE ? "  r4-best OK (1429517790255)" : `  R4 MISMATCH, expected 1429517790255`);
  const r10 = loadScheduleFile(`${repoDir}/rounds/r10-best.json`);
  const r10Dec = listToDec(r10);
  const r10R = fastEval(r10Dec.act, r10Dec.pct);
  console.log(`rounds/r10-best.json:   ${describe(r10R)} decisions=${r10.length}`);
  console.log(r10R.score === 1429339727780n ? "  r10-best OK (1429339727780 = true engine score)" : `  R10 MISMATCH, expected 1429339727780`);
  return incR.score === INCUMBENT_SCORE && r4R.score === R4_SCORE && r10R.score === 1429339727780n;
}

// ---------------------------------------------------------------------------
// Pareto beam search (round 12, angle 2).
//
// The stepwise evaluator below (applyFills / applyDecisions) is a
// transliteration of fastEval's per-step loop into an explicit state
// object. Every line mirrors fastEval:
//   - fills: pending orders decided at step s-1 fill at step s opens;
//     a buy fills only if got > 0 (else rejected, spend NOT deducted);
//     a sell always fills; an order whose asset has NO candle at the
//     fill step is DROPPED silently (no fill, no rejection) — verbatim
//     from fastEval's `if (open === null) continue;` + `pN = 0`.
//   - decisions: candles are walked in flat order; _latest[a] is set to
//     the current close BEFORE that asset's decision, so a decision's
//     sizing equity uses the current close for assets already visited
//     this step and the previous close for the rest — exactly as in
//     fastEval. Decisions never move btc/qty until the next step's
//     fill, so the post-step equity is identical for all children of
//     one parent; siblings differ only in holdings / pending orders.
//   - pct gate: a leg outside 20..100 is a HOLD (skipped silently,
//     NOT counted as rejected) — same as fastEval.
//   - drawdown: the running peak / worst (e, peak) pair is updated
//     with the post-step equity in the same order as fastEval's curve
//     scan (peak first, then the ratio check), so the incremental
//     worstE/worstPeak equals the full-curve result.
//   - terminal: liquidation at the latest closes minus the 10 bps fee,
//     then the final point is folded into the drawdown pair exactly
//     as fastEval appends finalBtc to the curve before scanning.
//
// Retention (Bro's rule, rounds/beam-design.md): the Pareto frontier
// on (equity, worstDD) is computed WITHIN buckets keyed by (holdings
// signature + pending-order signature). Holdings bands are tenths of
// post-step equity per asset (0..9, "-" when not held). Each bucket
// is guaranteed MIN_PER_BUCKET slots; the remaining width is filled
// by global current-score ranking (equity x worstE / worstPeak, i.e.
// the score if the run ended now) with a per-bucket cap, relaxed only
// if slots would otherwise stay empty.
// ---------------------------------------------------------------------------

const PCT_GRID = [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];
const BUYBUY_SPLITS: [number, number][] = [[20, 20], [25, 25], [30, 30], [40, 40], [50, 50], [20, 40], [40, 20], [25, 50], [50, 25]];
const SELLBUY_PCTS: [number, number][] = [[50, 25], [50, 50], [100, 25], [100, 50]];
const SELLSELL_PCTS: [number, number][] = [[50, 50], [100, 100]];
const MIN_PER_BUCKET = 8;
// Incremental frontier maintenance: children are merged into per-bucket
// arrays as they are generated, and each bucket's array is reduced to
// its Pareto frontier every FILTER_EVERY_PARENTS parents (and once at
// step end). This is EXACT, not an approximation: Pareto domination
// is transitive, so frontier(union) = frontier(frontier(A) ∪ B), and
// the tie-keep (≤4 per exact (equity, DD)) is stable under V8's stable
// sort, keeping the earliest arrivals in both cases. It bounds peak
// memory to the sum of the bucket frontiers instead of all children
// (~320-640k states/step at width 4000).
const FILTER_EVERY_PARENTS = 100;

const R12BEAM = `${repoDir}/rounds/r12-beam-best.json`;

let validityMismatches = 0;

interface PendingOrder { a: number; side: 1 | 2; spend: bigint; qty: bigint }
interface HistNode { t: number; a: number; act: "buy" | "sell"; pct: number; prev: HistNode | null }

interface BeamState {
  btc: bigint;
  qty: [bigint, bigint, bigint];
  latest: (bigint | null)[];
  pending: PendingOrder[];
  peak: bigint; worstE: bigint; worstPeak: bigint;
  eq: bigint; dd: bigint;
  trades: number; fees: bigint; rejected: number;
  hist: HistNode | null; nDec: number;
}

interface Leg { a: number; act: "buy" | "sell"; pct: number }

function equityOf(btc: bigint, qty: [bigint, bigint, bigint], latest: (bigint | null)[]): bigint {
  let e = btc;
  for (let a = 0; a < 3; a++) if (qty[a] > 0n && latest[a] !== null) e += value(qty[a], latest[a]!);
  return e;
}

function initialState(): BeamState {
  return {
    btc: START_BTC, qty: [0n, 0n, 0n], latest: [null, null, null], pending: [],
    peak: START_BTC, worstE: START_BTC, worstPeak: START_BTC,
    eq: START_BTC, dd: 0n, trades: 0, fees: 0n, rejected: 0, hist: null, nDec: 0,
  };
}

// Fill the parent's pending orders at step s opens. Returns a NEW state
// (pending consumed); eq/dd are stale until applyDecisions recomputes
// them after the step's decisions.
function applyFills(st: BeamState, s: number): BeamState {
  let btc = st.btc;
  const qty: [bigint, bigint, bigint] = [st.qty[0], st.qty[1], st.qty[2]];
  let trades = st.trades, fees = st.fees, rejected = st.rejected;
  const opens = stepOpenA[s];
  for (const p of st.pending) {
    const open = opens[p.a];
    if (open === null) continue; // dropped silently, mirroring fastEval
    if (p.side === 1) {
      const af = afterFee(p.spend);
      const got = (af * UNIT) / open;
      if (got > 0n) {
        fees += p.spend - af;
        btc -= p.spend; qty[p.a] += got; trades += 1;
      } else rejected += 1;
    } else {
      const gross = value(p.qty, open);
      const af = afterFee(gross);
      fees += gross - af;
      btc += af;
      qty[p.a] -= p.qty;
      trades += 1;
    }
  }
  return { ...st, btc, qty, pending: [], trades, fees, rejected };
}

// Apply this step's decisions (at most one per asset, given as
// legsByAsset indexed by asset) to a post-fill state. Walks the
// step's candles in flat order, updating latest[a] before each
// asset's decision — exactly fastEval's decision loop.
function applyDecisions(filled: BeamState, s: number, legsByAsset: (Leg | null)[]): { state: BeamState; applied: number; rejectedDelta: number } {
  const btc = filled.btc;
  const qty: [bigint, bigint, bigint] = [filled.qty[0], filled.qty[1], filled.qty[2]];
  const latest: (bigint | null)[] = [filled.latest[0], filled.latest[1], filled.latest[2]];
  const rejectedBefore = filled.rejected;
  let rejected = filled.rejected;
  const pending: PendingOrder[] = [];
  let hist = filled.hist;
  let nDec = filled.nDec;
  let applied = 0;
  const off = stepOff[s];
  const cnt = stepCnt[s];
  for (let k = 0; k < cnt; k++) {
    const gi = off + k;
    const a = cAsset[gi];
    latest[a] = cClose[gi];
    const leg = legsByAsset[a];
    if (leg === null || leg === undefined) continue;
    // pct gate: outside 20..100 is a HOLD (skipped, not rejected).
    if (leg.pct < 20 || leg.pct > 100) continue;
    const e = equityOf(btc, qty, latest);
    const sized = (e * BigInt(leg.pct)) / 100n;
    if (leg.act === "buy") {
      let committed = 0n;
      for (const p of pending) if (p.side === 1) committed += p.spend;
      if (sized > btc - committed || sized <= 0n) { rejected += 1; continue; }
      pending.push({ a, side: 1, spend: sized, qty: 0n });
    } else {
      const held = qty[a];
      let promised = 0n;
      for (const p of pending) if (p.side === 2 && p.a === a) promised += p.qty;
      let q = (sized * UNIT) / cClose[gi];
      if (q >= held) q = held;
      if (q > held - promised) q = held - promised;
      if (q <= 0n) { rejected += 1; continue; }
      pending.push({ a, side: 2, spend: 0n, qty: q });
    }
    hist = { t: cT[gi], a, act: leg.act, pct: leg.pct, prev: hist };
    nDec += 1;
    applied += 1;
  }
  const eq = equityOf(btc, qty, latest);
  let peak = filled.peak, worstE = filled.worstE, worstPeak = filled.worstPeak;
  if (eq > peak) peak = eq;
  if (eq * worstPeak < worstE * peak) { worstE = eq; worstPeak = peak; }
  const dd = ((worstPeak - worstE) * 1_000_000n) / worstPeak;
  return {
    state: {
      btc, qty, latest, pending, peak, worstE, worstPeak, eq, dd,
      trades: filled.trades, fees: filled.fees, rejected, hist, nDec,
    },
    applied, rejectedDelta: rejected - rejectedBefore,
  };
}

// Equity as seen by each asset's decision turn at step s: current close
// for assets already visited this step, previous close for the rest.
// Decisions never move btc/qty within a step, so this is independent
// of which legs are chosen — it is computed once per parent state.
function eqAtTurns(filled: BeamState, s: number): (bigint | null)[] {
  const latest: (bigint | null)[] = [filled.latest[0], filled.latest[1], filled.latest[2]];
  const out: (bigint | null)[] = [null, null, null];
  const off = stepOff[s];
  for (let k = 0; k < stepCnt[s]; k++) {
    const gi = off + k;
    const a = cAsset[gi];
    latest[a] = cClose[gi];
    out[a] = equityOf(filled.btc, filled.qty, latest);
  }
  return out;
}

// Exact validity pre-check for a combo (legs in candle order): mirrors
// the validity rules applyDecisions enforces, so a combo that passes
// here must apply fully there. Any disagreement is counted in
// validityMismatches (tripwire — it must stay 0).
function legsValid(filled: BeamState, s: number, legs: Leg[], eqAt: (bigint | null)[]): boolean {
  let committed = 0n;
  const promised: [bigint, bigint, bigint] = [0n, 0n, 0n];
  for (const leg of legs) {
    if (leg.pct < 20 || leg.pct > 100) return false;
    const e = eqAt[leg.a];
    if (e === null) return false; // asset has no candle at this step
    const sized = (e * BigInt(leg.pct)) / 100n;
    if (leg.act === "buy") {
      if (sized > filled.btc - committed || sized <= 0n) return false;
      committed += sized;
    } else {
      const held = filled.qty[leg.a];
      const gi = giAt(leg.a, s);
      let q = (sized * UNIT) / cClose[gi];
      if (q >= held) q = held;
      if (q > held - promised[leg.a]) q = held - promised[leg.a];
      if (q <= 0n) return false;
      promised[leg.a] += q;
    }
  }
  return true;
}

// All candidate decision combos for step s: hold, singles (buy/sell
// each present asset at every pct in the grid), and the curated dual
// subset (buy+buy splits, sell+buy, sell+sell). Combos are returned
// in candle order and pre-filtered to engine-valid ones only.
function combosForStep(filled: BeamState, s: number, eqAt: (bigint | null)[]): Leg[][] {
  const present: number[] = [];
  for (let k = 0; k < stepCnt[s]; k++) present.push(cAsset[stepOff[s] + k]);
  const combos: Leg[][] = [[]];
  for (const a of present) {
    for (const pct of PCT_GRID) {
      combos.push([{ a, act: "buy", pct }]);
      combos.push([{ a, act: "sell", pct }]);
    }
  }
  for (let i = 0; i < present.length; i++) {
    for (let j = i + 1; j < present.length; j++) {
      const A = present[i], B = present[j];
      for (const [p, q] of BUYBUY_SPLITS) combos.push([{ a: A, act: "buy", pct: p }, { a: B, act: "buy", pct: q }]);
      for (const [p, q] of SELLSELL_PCTS) combos.push([{ a: A, act: "sell", pct: p }, { a: B, act: "sell", pct: q }]);
    }
  }
  for (const A of present) {
    for (const B of present) {
      if (A === B) continue;
      for (const [sp, bp] of SELLBUY_PCTS) {
        // keep legs in candle order (present order)
        const legs: Leg[] = [{ a: A, act: "sell", pct: sp }, { a: B, act: "buy", pct: bp }];
        legs.sort((x, y) => present.indexOf(x.a) - present.indexOf(y.a));
        combos.push(legs);
      }
    }
  }
  return combos.filter((legs) => legsValid(filled, s, legs, eqAt));
}

function expandParent(parent: BeamState, s: number): BeamState[] {
  const filled = applyFills(parent, s);
  const eqAt = eqAtTurns(filled, s);
  const combos = combosForStep(filled, s, eqAt);
  const out: BeamState[] = [];
  for (const legs of combos) {
    const legsByAsset: (Leg | null)[] = [null, null, null];
    for (const leg of legs) legsByAsset[leg.a] = leg;
    const { state, applied } = applyDecisions(filled, s, legsByAsset);
    if (applied !== legs.length) { validityMismatches += 1; continue; }
    out.push(state);
  }
  return out;
}

// Bucket key: holdings signature (per-asset band = tenths of post-step
// equity, "-" when not held) + pending-order signature (asset+side).
function bucketKey(st: BeamState): string {
  const parts: string[] = [];
  for (let a = 0; a < 3; a++) {
    if (st.qty[a] === 0n) { parts.push(`${ASSETS[a]}-`); continue; }
    const v = st.latest[a] === null ? 0n : value(st.qty[a], st.latest[a]!);
    const band = st.eq > 0n ? Math.min(9, Number((v * 10n) / st.eq)) : 9;
    parts.push(`${ASSETS[a]}${band}`);
  }
  const pend = st.pending.length === 0 ? "-" :
    st.pending.map((p) => `${ASSETS[p.a]}${p.side === 1 ? "B" : "S"}`).join("+");
  return `${parts.join(".")}|${pend}`;
}

// Score if the run ended now (equity x worstE / worstPeak). Ranking
// proxy only — the true terminal score liquidates holdings first.
function currentScore(st: BeamState): bigint {
  return (st.eq * st.worstE) / st.worstPeak;
}

// Pareto frontier on (equity, worstDD) within one bucket: sorted by
// equity desc, a state is kept iff its DD is strictly below every
// higher-equity state's DD. Exact (equity, DD) ties keep up to 4
// representatives — siblings share (equity, DD) but differ in exact
// holdings, and the tie-keep preserves that diversity.
function paretoFrontier(bucket: BeamState[]): BeamState[] {
  const sorted = [...bucket].sort((x, y) =>
    x.eq > y.eq ? -1 : x.eq < y.eq ? 1 : (x.dd < y.dd ? -1 : x.dd > y.dd ? 1 : 0));
  const kept: BeamState[] = [];
  let minDD: bigint | null = null;
  let lastEq: bigint | null = null, lastDD: bigint | null = null, tieCount = 0;
  for (const st of sorted) {
    if (minDD === null || st.dd < minDD) {
      kept.push(st);
      minDD = st.dd; lastEq = st.eq; lastDD = st.dd; tieCount = 1;
    } else if (lastEq !== null && st.eq === lastEq && st.dd === lastDD && tieCount < 4) {
      kept.push(st);
      tieCount += 1;
    }
  }
  return kept;
}

// Final selection from per-bucket frontiers (each array must already
// be a Pareto frontier — the beam loop maintains this incrementally):
// MIN_PER_BUCKET guaranteed per bucket, the rest by global
// current-score ranking with a per-bucket cap, relaxed only if slots
// would otherwise stay empty.
function selectFromFrontiers(byBucket: Map<string, BeamState[]>, width: number): BeamState[] {
  const taken: BeamState[] = [];
  const takenSet = new Set<BeamState>();
  const takenByBucket = new Map<string, number>();
  const pool: { st: BeamState; cs: bigint; key: string }[] = [];
  const maxPerBucket = Math.max(2 * MIN_PER_BUCKET, Math.floor(width / 8));
  for (const [key, frontier] of byBucket) {
    const scored = frontier.map((st) => ({ st, cs: currentScore(st), key }));
    scored.sort((x, y) => (x.cs > y.cs ? -1 : x.cs < y.cs ? 1 : 0));
    const n = Math.min(MIN_PER_BUCKET, scored.length);
    for (let i = 0; i < n; i++) { taken.push(scored[i].st); takenSet.add(scored[i].st); }
    takenByBucket.set(key, n);
    for (let i = n; i < scored.length; i++) pool.push(scored[i]);
  }
  pool.sort((x, y) => (x.cs > y.cs ? -1 : x.cs < y.cs ? 1 : 0));
  for (const { st, key } of pool) {
    if (taken.length >= width) break;
    if ((takenByBucket.get(key) ?? 0) >= maxPerBucket) continue;
    taken.push(st); takenSet.add(st);
    takenByBucket.set(key, (takenByBucket.get(key) ?? 0) + 1);
  }
  if (taken.length < width) {
    for (const { st } of pool) {
      if (taken.length >= width) break;
      if (takenSet.has(st)) continue;
      taken.push(st); takenSet.add(st);
    }
  }
  return taken;
}

// True terminal score: liquidate holdings at the latest closes minus
// the 10 bps fee, then fold the final point into the drawdown pair —
// exactly fastEval's tail.
function terminalScore(st: BeamState): { score: bigint; finalBtc: bigint; ddPpm: bigint; fees: bigint } {
  let finalBtc = st.btc;
  let fees = st.fees;
  for (let a = 0; a < 3; a++) {
    if (st.qty[a] > 0n && st.latest[a] !== null) {
      const gross = value(st.qty[a], st.latest[a]!);
      fees += gross - afterFee(gross);
      finalBtc += afterFee(gross);
    }
  }
  let peak = st.peak, worstE = st.worstE, worstPeak = st.worstPeak;
  if (finalBtc > peak) peak = finalBtc;
  if (finalBtc * worstPeak < worstE * peak) { worstE = finalBtc; worstPeak = peak; }
  return {
    score: (finalBtc * worstE) / worstPeak,
    finalBtc,
    ddPpm: ((worstPeak - worstE) * 1_000_000n) / worstPeak,
    fees,
  };
}

function reconstruct(st: BeamState): GDecision[] {
  const out: GDecision[] = [];
  let node = st.hist;
  while (node !== null) {
    out.push({ t: node.t, a: node.a, act: node.act, pct: node.pct });
    node = node.prev;
  }
  out.reverse();
  return out;
}

function beam(width: number, outPath: string): void {
  if (!(width >= 1)) width = 4000;
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); return; }
  console.log(`beam: width=${width} steps=${NSTEPS} minPerBucket=${MIN_PER_BUCKET} pctGrid=${PCT_GRID.length}`);
  let frontier: BeamState[] = [initialState()];
  let bestProxy = 0n;
  for (let s = 0; s < NSTEPS; s++) {
    const byBucket = new Map<string, BeamState[]>();
    const addChildren = (children: BeamState[]) => {
      for (const st of children) {
        const key = bucketKey(st);
        const arr = byBucket.get(key);
        if (arr === undefined) byBucket.set(key, [st]); else arr.push(st);
      }
    };
    const filterBuckets = () => { for (const [key, arr] of byBucket) byBucket.set(key, paretoFrontier(arr)); };
    for (let i = 0; i < frontier.length; i++) {
      addChildren(expandParent(frontier[i], s));
      if ((i + 1) % FILTER_EVERY_PARENTS === 0) filterBuckets();
    }
    filterBuckets();
    frontier = selectFromFrontiers(byBucket, width);
    if ((s + 1) % 24 === 0 || s === NSTEPS - 1) {
      let bp = 0n;
      for (const st of frontier) { const cs = currentScore(st); if (cs > bp) bp = cs; }
      if (bp > bestProxy) bestProxy = bp;
      console.log(`  beam step ${s + 1}/${NSTEPS}: ${frontier.length} states, best current-score proxy=${btcString(bp)}`);
    }
  }
  let best: BeamState | null = null;
  let bestT: { score: bigint; finalBtc: bigint; ddPpm: bigint; fees: bigint } | null = null;
  for (const st of frontier) {
    const t = terminalScore(st);
    if (bestT === null || t.score > bestT.score ||
        (t.score === bestT.score && (t.finalBtc > bestT.finalBtc ||
         (t.finalBtc === bestT.finalBtc && t.ddPpm < bestT.ddPpm)))) {
      best = st; bestT = t;
    }
  }
  if (best === null || bestT === null) { console.log("BEAM DONE: empty frontier"); return; }
  const list = reconstruct(best);
  saveScheduleFile(outPath, list);
  const txt = `score=${btcString(bestT.score)} final=${btcString(bestT.finalBtc)} ddPpm=${bestT.ddPpm} trades=${best.trades} fees=${btcString(bestT.fees)} rejected=${best.rejected} decisions=${list.length}`;
  writeFileSync(outPath.replace(/\.json$/, ".txt"), txt + "\n");
  console.log(`** round-12 BEAM best: ${txt}`);
  console.log(`wrote ${outPath}`);
  // Cross-check the reconstruction through the certified replica.
  const dec = listToDec(list);
  const r = fastEval(dec.act, dec.pct);
  console.log(`fastEval cross-check: ${describe(r)} decisions=${list.length}`);
  console.log(r.score === bestT.score && r.finalBtc === bestT.finalBtc && r.ddPpm === bestT.ddPpm
    ? "  cross-check MATCH" : "  CROSS-CHECK MISMATCH — do not trust the beam output");
  console.log(bestT.score > INCUMBENT_SCORE ? `beats incumbent: YES (+${btcString(bestT.score - INCUMBENT_SCORE)} BTC)` : `beats incumbent: no (${btcString(INCUMBENT_SCORE - bestT.score)} BTC behind)`);
  console.log(bestT.score > RANK1_SCORE ? `beats rank 1 (1.429529): YES` : `beats rank 1 (1.429529): no`);
  console.log(`validity mismatches (pre-check vs stepwise): ${validityMismatches}`);
  console.log(`BEAM DONE: best score=${btcString(bestT.score)}`);
}

// Replay a schedule file through the beam's stepwise evaluator and
// compare against fastEval on the same file. Both must agree to the
// pico on score / final / dd / trades / fees / rejected.
function forcePath(inPath: string): void {
  const list = loadScheduleFile(inPath);
  const byStep = new Map<number, (Leg | null)[]>();
  let dup = 0;
  for (const d of list) {
    const gi = giOfTA.get(`${d.t}|${d.a}`);
    if (gi === undefined) { console.log(`  warning: no candle at ${d.t}|${ASSETS[d.a]} — skipped`); continue; }
    const s = stepOfGi(gi);
    let arr = byStep.get(s);
    if (arr === undefined) { arr = [null, null, null]; byStep.set(s, arr); }
    if (arr[d.a] !== null) { dup += 1; continue; }
    arr[d.a] = { a: d.a, act: d.act, pct: d.pct };
  }
  if (dup > 0) console.log(`  warning: ${dup} duplicate (step, asset) decisions ignored (first kept)`);
  let st = initialState();
  for (let s = 0; s < NSTEPS; s++) {
    const filled = applyFills(st, s);
    const { state } = applyDecisions(filled, s, byStep.get(s) ?? [null, null, null]);
    st = state;
  }
  const t = terminalScore(st);
  console.log(`force-path ${inPath}: decisions=${list.length}`);
  console.log(`  stepwise: score=${btcString(t.score)} final=${btcString(t.finalBtc)} ddPpm=${t.ddPpm} trades=${st.trades} fees=${btcString(t.fees)} rejected=${st.rejected}`);
  const dec = listToDec(list);
  const r = fastEval(dec.act, dec.pct);
  console.log(`  fastEval: ${describe(r)} decisions=${list.length}`);
  const match = t.score === r.score && t.finalBtc === r.finalBtc && t.ddPpm === r.ddPpm &&
    st.trades === r.trades && t.fees === r.fees && st.rejected === r.rejected;
  console.log(match ? "  force-path MATCH" : "  FORCE-PATH MISMATCH — stepwise evaluator diverges from fastEval");
}

// ---------------------------------------------------------------------------

const cmd = process.argv[2] ?? "validate";
if (cmd === "validate") {
  validate();
} else if (cmd === "beam") {
  const width = Number(process.argv[3] ?? "4000");
  const outPath = process.argv[4] ?? R12BEAM;
  beam(width, outPath);
} else if (cmd === "force-path") {
  if (!process.argv[3]) { console.log("usage: node optimize13.ts force-path <schedule.json>"); }
  else forcePath(process.argv[3]);
} else {
  console.log(`unknown command ${cmd}`);
  console.log(`usage: node optimize13.ts validate | beam [width=4000] [outPath] | force-path <schedule.json>`);
}
