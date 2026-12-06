// optimize14.ts — BTC Ledger A*-guided Pareto beam search, round 13.
//
// Round 12 angle 2 (optimize13.ts) completed at 1.358580545078, far
// below the incumbent 1.429517790255: its per-step ranking used raw
// current equity, so the beam chased short-term equity and pruned
// away the ridge that leads to final 1.4372. Round 13 keeps the
// round-12 beam's stepwise evaluator, expansion combos and bucketed
// Pareto retention EXACTLY, and changes only the guidance (Bro's
// design):
//   1. a DP foresight table V[t][x] — the best achievable final BTC
//      per 1 BTC of equity marked at step t while in position x
//      (cash / ETH / SOL / RAY), under full-switch continuations —
//      built by a BACKWARD DP over the same fill-time transition
//      model as the codebase's DP seed (dpSeed, copied verbatim
//      from optimize12.ts; optimize13.ts itself carried no DP code);
//   2. states are ranked by projectedFinal (marked value projected
//      through V) instead of raw current equity, both in the Pareto
//      frontier and in the global fill ranking;
//   3. the incumbent's own trajectory is replayed through the
//      stepwise evaluator and injected into the beam at every step,
//      flagged protected so retention can never prune it — the
//      partial / split branches off the incumbent ridge are the
//      point of this run.
//
// The dataset loading and fastEval sections below are copied VERBATIM
// from optimize13.ts (which copied them from optimize12.ts) — the
// certified-faithful engine replica (pct gate 20..100, 10 bps fees,
// pending orders fill at the NEXT step's open, score = final x
// (1 - max drawdown)). validate() is likewise inherited, extended
// with the round-13 DP checks. The beam's stepwise evaluator
// (applyFills / applyDecisions) is unchanged from optimize13.ts, so
// `force-path` must still reproduce fastEval to the pico.
//
// See rounds/beam14-build-note.md for the design, the exact DP
// construction, and every flagged approximation.
//
// Usage:
//   node optimize14.ts validate
//   node optimize14.ts beam [width=4000] [outPath=rounds/r13-beam-best.json]
//   node optimize14.ts force-path <schedule.json>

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
// DP foresight (round 13, change 1).
//
// PROVENANCE — read this before trusting anything below: optimize13.ts
// contains NO DP code (the round-12 build deliberately did not copy
// the seed generators). The codebase's only DP is dpSeed in
// optimize12.ts, ported VERBATIM below (with its helpers mulberry32
// and openF). optimize12's campaign names dpSeed(rnd, 0, 1) the
// "dp-exact" seed; its emitted schedule is the "DP seed" whose
// fastEval final — 1.437271942784 — the campaign history quotes as the
// full-switch foresight bound.
//
// dpSeed is a FORWARD pass in float log space: it yields one optimal
// path, not a per-step value table, so it cannot directly give
// V[t][x]. The table is therefore built by an equivalent BACKWARD DP
// (buildDpTable) over the same fill-time transition model, in exact
// fixed-point bigint arithmetic:
//
//   Fill times f = 0..NSTEPS-1 are the opens of steps 0..NSTEPS-1.
//   A position is cash, or a single asset entered at open f (marked
//   at open f) — dpSeed's state semantics exactly. Per fill step the
//   only transitions are: cash stays cash; cash enters asset a at
//   open f+1 (x fee, marked at the entry open); holding a grows by
//   open(f+1)/open(f) and either stays in a or exits to cash (x fee).
//   There is NO direct asset->asset transition (a switch passes
//   through cash over two fill times), exactly as in dpSeed. At the
//   last fill time, holding a liquidates at the last close x fee;
//   cash is itself.
//
//   dpV[t][x] (x = 0 cash, 1..3 = ASSETS[x-1]) = pico of final BTC
//   per UNIT pico marked at open of step t in position x, under
//   those transitions. V[t][cash] = dpV[t][0].
//
// The DP model is multiplicative (stake-linear, no flooring), so the
// table is exact UNDER THE MODEL. The engine is not the model: its
// floored operations (sell sizing can leave dust, buys floor twice)
// make the DP seed schedule's engine final differ from the model's
// optimum by a small pico delta. validate() therefore prints BOTH
// lines: the pico-exact engine identity on the dp-seed schedule, and
// the table's V[0][cash] with its delta. See beam14-build-note.md.
// ---------------------------------------------------------------------------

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

// Open price of asset a at step s as a float (NaN when absent).
function openF(a: number, s: number): number {
  const o = stepOpenA[s][a];
  return o === null ? NaN : Number(o);
}

// Single-position DP over fill times — copied VERBATIM from
// optimize12.ts (only the surrounding section comment is new). State
// at fill time f: cash, or holding asset a (entered at open f). Each
// step you may stay, exit to cash at the open (x fee), or (from cash)
// enter at the open (x fee). Maximizes log final value; per-step
// noise and a fee multiplier give diverse near-optimal variants.
// Decisions are emitted in engine space: entering at open f means a
// buy decided at step f-1; exiting at open f means a sell decided at
// step f-1. The DP maximizes the final balance only (no drawdown
// term). With noiseAmp = 0 the rnd is never consumed and the result
// is the deterministic "dp-exact" seed of the optimize12 campaign.
function dpSeed(rnd: () => number, noiseAmp: number, feeMult: number): { act: Int8Array; pct: Int16Array } {
  const FEE = Math.pow(0.997, feeMult);
  const F = NSTEPS; // fill times 0..NSTEPS-1 use opens of steps 0..NSTEPS-1
  // val[f][state], state 0 = cash, 1..3 = asset state-1
  let prev = [0, -Infinity, -Infinity, -Infinity];
  // backpointers: choice[f][state] = previous state
  const choice: Int8Array[] = [];
  for (let f = 0; f < F; f++) choice.push(new Int8Array(4).fill(-1));
  for (let f = 0; f < F - 1; f++) {
    const next = [-Infinity, -Infinity, -Infinity, -Infinity];
    // cash -> cash
    next[0] = prev[0]; choice[f][0] = 0;
    for (let a = 0; a < 3; a++) {
      const o0 = openF(a, f), o1 = openF(a, f + 1);
      const holdRet = isFinite(o0) && isFinite(o1) && o0 > 0 ? Math.log(o1 / o0) : -Infinity;
      // stay holding a
      if (prev[a + 1] + holdRet > next[a + 1]) { next[a + 1] = prev[a + 1] + holdRet; choice[f][a + 1] = a + 1; }
      // exit a -> cash at open f+1? No: exit decided at f fills at open f+1,
      // so cash at f+1 = holding value grown to f+1, times fee.
      if (prev[a + 1] + holdRet + Math.log(FEE) > next[0]) { next[0] = prev[a + 1] + holdRet + Math.log(FEE); choice[f][0] = a + 1; }
      // enter from cash: buy decided at f fills at open f+1 — value at f+1
      // is cash * fee (position marked at its entry open).
      if (prev[0] + Math.log(FEE) > next[a + 1] && isFinite(o1)) { next[a + 1] = prev[0] + Math.log(FEE); choice[f][a + 1] = 0; }
    }
    // noise for diversity (applied to transitions into f+1)
    if (noiseAmp > 0) for (let sIdx = 0; sIdx < 4; sIdx++) if (isFinite(next[sIdx])) next[sIdx] += (rnd() * 2 - 1) * noiseAmp;
    prev = next;
  }
  // Final liquidation: holding a is sold at the last close with fee.
  let bestState = 0;
  let bestVal = prev[0];
  for (let a = 0; a < 3; a++) {
    const oLast = openF(a, F - 1);
    const cLast = stepCloseA[F - 1][a];
    if (!isFinite(oLast) || cLast === null) continue;
    const v = prev[a + 1] + Math.log(Number(cLast) / oLast) + Math.log(FEE);
    if (v > bestVal) { bestVal = v; bestState = a + 1; }
  }
  // Backtrack states per fill time.
  const states = new Int8Array(F);
  let cur = bestState;
  for (let f = F - 1; f >= 0; f--) {
    states[f] = cur;
    if (f > 0) {
      const c = choice[f - 1][cur];
      cur = c >= 0 ? c : 0;
    }
  }
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  // A transition between fill time f-1's state and fill time f's state
  // is decided at step f-1.
  for (let f = 1; f < F; f++) {
    const from = states[f - 1], to = states[f];
    if (from === to) continue;
    if (from >= 1 && to === 0) {
      const gi = giAt(from - 1, f - 1);
      if (gi >= 0) { act[gi] = 2; pct[gi] = 100; }
    } else if (from === 0 && to >= 1) {
      const gi = giAt(to - 1, f - 1);
      if (gi >= 0) { act[gi] = 1; pct[gi] = 100; }
    } else if (from >= 1 && to >= 1) {
      // direct switch: sell old + buy new, both decided at step f-1
      const gOld = giAt(from - 1, f - 1);
      const gNew = giAt(to - 1, f - 1);
      if (gOld >= 0) { act[gOld] = 2; pct[gOld] = 100; }
      if (gNew >= 0) { act[gNew] = 1; pct[gNew] = 100; }
    }
  }
  return { act, pct };
}

// The DP seed's fastEval final (the full-switch foresight bound), as
// recorded by the round-8 / round-11 campaigns. This is an ENGINE
// number (bigint pico), not the DP model's float optimum.
const DP_FINAL_TARGET = 1_437_271_942_784n;

// Backward DP over dpSeed's transition model, in fixed-point bigint
// (values are pico of final per UNIT pico marked). See the section
// comment above for the model. Two spots extend the model where it is
// undefined — flagged here and in the build note: when an asset has
// no candle at a fill time, dpSeed makes positions in it unreachable
// (-Infinity); the table instead CARRIES the position's multiplier
// forward unchanged (engine-true for the quantity; the marking basis
// shifts), and at the last fill time a missing candle falls back to
// the liquidate-now multiplier afterFee(UNIT). If the dataset has no
// missing opens these fallbacks never trigger.
function buildDpTable(): bigint[][] {
  const F = NSTEPS;
  const V: bigint[][] = new Array(F);
  // Base: last fill time. Cash is itself; holding a liquidates at the
  // last close x fee (dpSeed's terminal rule).
  {
    const row: bigint[] = [UNIT, afterFee(UNIT), afterFee(UNIT), afterFee(UNIT)];
    for (let a = 0; a < 3; a++) {
      const o = stepOpenA[F - 1][a];
      const c = stepCloseA[F - 1][a];
      if (o !== null && c !== null) row[a + 1] = afterFee((UNIT * c) / o);
    }
    V[F - 1] = row;
  }
  for (let f = F - 2; f >= 0; f--) {
    const row: bigint[] = [0n, 0n, 0n, 0n];
    // Cash: stay cash, or enter any asset at open f+1 (x fee, then
    // that asset's continuation from f+1).
    let bestCash = V[f + 1][0];
    for (let a = 0; a < 3; a++) {
      if (stepOpenA[f + 1][a] === null) continue; // entry needs the f+1 open
      const enter = (afterFee(UNIT) * V[f + 1][a + 1]) / UNIT;
      if (enter > bestCash) bestCash = enter;
    }
    row[0] = bestCash;
    // Holding a: grow the marked value to open f+1, then hold in a or
    // exit to cash (x fee) and take the cash continuation.
    for (let a = 0; a < 3; a++) {
      const o0 = stepOpenA[f][a];
      const o1 = stepOpenA[f + 1][a];
      if (o0 === null || o1 === null) { row[a + 1] = V[f + 1][a + 1]; continue; } // carry fallback (see above)
      const grown = (UNIT * o1) / o0;
      const hold = (grown * V[f + 1][a + 1]) / UNIT;
      const exit = (afterFee(grown) * V[f + 1][0]) / UNIT;
      row[a + 1] = hold > exit ? hold : exit;
    }
    V[f] = row;
  }
  return V;
}

const dpV: bigint[][] = buildDpTable();

// projectedFinal(state, t): the state's marked value projected to
// the final balance through the DP table —
//   cashBtc x V[t][cash] + sum_a qty_a x latestPrice_a x V[t][a]
// with every term in pico (value() marks qty at latestPrice; the
// table entries are per-UNIT multipliers). Pending orders are valued
// AS MARKED: a pending buy's spend still sits in btc (projected at
// the cash multiplier) and a pending sell's qty still sits in qty
// (projected at the asset multiplier) — the fill at step t+1's open
// (its price move and fee) is NOT projected. Approximation flagged
// in the build note.
function projectedFinal(btc: bigint, qty: [bigint, bigint, bigint], latest: (bigint | null)[], t: number): bigint {
  const row = dpV[t];
  let p = (btc * row[0]) / UNIT;
  for (let a = 0; a < 3; a++) {
    if (qty[a] > 0n && latest[a] !== null) p += (value(qty[a], latest[a]!) * row[a + 1]) / UNIT;
  }
  return p;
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
  // Round 13 DP checks — PRINTED ONLY: validate()'s return value
  // stays the original three fastEval checks, so a pico-level
  // model-vs-engine delta in the DP lines can never abort the beam;
  // a STRUCTURAL porting error would instead show up here as a large
  // delta or a dp-seed mismatch. See rounds/beam14-build-note.md.
  const dp = dpSeed(mulberry32(1), 0, 1);
  let dpDecisions = 0;
  for (let gi = 0; gi < NC; gi++) if (dp.act[gi] !== 0) dpDecisions += 1;
  const dpR = fastEval(dp.act, dp.pct);
  console.log(`dp seed (dpSeed noise=0, feeMult=1): final=${btcString(dpR.finalBtc)} decisions=${dpDecisions}`);
  console.log(dpR.finalBtc === DP_FINAL_TARGET ? "  dp seed OK (1437271942784 = DP seed final, engine-exact)" : `  DP SEED FINAL MISMATCH, expected 1437271942784 — the ported dpSeed is not the historical seed; distrust the DP lines below`);
  const v0 = dpV[0][0];
  console.log(`V[0][cash] (backward DP table): ${btcString(v0)} target=${btcString(DP_FINAL_TARGET)} delta=${v0 - DP_FINAL_TARGET} pico`);
  console.log(v0 === DP_FINAL_TARGET ? "  V[0][cash] OK (1437271942784)" : "  V[0][cash] model delta — the table is exact under the DP model; the pico-exact engine identity is the dp-seed line above (see rounds/beam14-build-note.md)");
  return incR.score === INCUMBENT_SCORE && r4R.score === R4_SCORE && r10R.score === 1429339727780n;
}

// ---------------------------------------------------------------------------
// A*-guided Pareto beam search (round 13).
//
// The stepwise evaluator below (applyFills / applyDecisions) is a
// transliteration of fastEval's per-step loop into an explicit state
// object, copied UNCHANGED from optimize13.ts. Every line mirrors
// fastEval:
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
// Retention (Bro's rule, rounds/beam-design.md) is unchanged from
// round 12: the Pareto frontier is computed WITHIN buckets keyed by
// (holdings signature + pending-order signature), each bucket is
// guaranteed MIN_PER_BUCKET slots, and the remaining width is filled
// by global ranking with a per-bucket cap, relaxed only if slots
// would otherwise stay empty. What changed in round 13 is the
// frontier's value axis and the fill ranking: both use the
// DP-projected final (state.proj, computed in applyDecisions as
// projectedFinal(state, s)) instead of raw equity — the frontier is
// on (projectedFinal, worstDD), and the global fill ranks by
// projectedScore = projectedFinal x worstE / worstPeak.
//
// Incumbent seeding (round 13, change 3): the incumbent schedule is
// replayed through the same stepwise evaluator (replayIncumbentStates)
// and the replayed state for step s is injected into the beam's
// buckets BEFORE retention at that step, flagged prot. Retention
// never drops a protected state: paretoFrontier exempts it from
// domination, and selectFromFrontiers takes protected states first,
// exempt from the per-bucket cap (they still consume total width, so
// under width pressure a protected state displaces the weakest
// unprotected states). Children expanded from a protected state are
// ordinary unprotected states — only the replayed trajectory itself
// is protected. The protected terminal state is a candidate for the
// beam best like any other, so the beam's best is never below the
// incumbent's 1.429517790255.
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
// the tie-keep (≤4 per exact (projectedFinal, DD)) is stable under
// V8's stable sort, keeping the earliest arrivals in both cases. It
// bounds peak memory to the sum of the bucket frontiers instead of
// all children (~320-640k states/step at width 4000).
const FILTER_EVERY_PARENTS = 100;

const R13BEAM = `${repoDir}/rounds/r13-beam-best.json`;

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
  // Round 13: projectedFinal(state, step) cached at creation
  // (applyDecisions) — the ranking axis that replaces raw eq in the
  // Pareto frontier and the global fill. proj of an applyFills
  // intermediate is stale by construction and never read: only
  // applyDecisions outputs (and the initial state) enter retention.
  proj: bigint;
  // Round 13: true only for the injected incumbent-replay states.
  prot: boolean;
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
    eq: START_BTC, dd: 0n, proj: projectedFinal(START_BTC, [0n, 0n, 0n], [null, null, null], 0), prot: false,
    trades: 0, fees: 0n, rejected: 0, hist: null, nDec: 0,
  };
}

// Fill the parent's pending orders at step s opens. Returns a NEW state
// (pending consumed); eq/dd/proj are stale until applyDecisions
// recomputes them after the step's decisions.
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
  // Round 13: every post-step state carries its DP projection for
  // step s, and is born unprotected (protection is assigned only to
  // the injected replay states, in beam()).
  const proj = projectedFinal(btc, qty, latest, s);
  return {
    state: {
      btc, qty, latest, pending, peak, worstE, worstPeak, eq, dd, proj, prot: false,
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
// Unchanged from round 12: the bands are computed from raw post-step
// equity (st.eq), NOT from the projection — only the frontier axis
// and the fill ranking changed.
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

// Projected score if the run ended now (projectedFinal x worstE /
// worstPeak) — the round-13 replacement for round 12's currentScore
// (which used raw equity). Ranking proxy only — the true terminal
// score liquidates holdings first.
function projectedScore(st: BeamState): bigint {
  return (st.proj * st.worstE) / st.worstPeak;
}

// Pareto frontier on (projectedFinal, worstDD) within one bucket:
// sorted by projectedFinal desc, a state is kept iff its DD is
// strictly below every higher-projection state's DD. Exact
// (projectedFinal, DD) ties keep up to 4 representatives — siblings
// share (projection, DD) but differ in exact holdings, and the
// tie-keep preserves that diversity. Protected states are exempt
// from domination and always kept; domination is computed among the
// unprotected states only.
function paretoFrontier(bucket: BeamState[]): BeamState[] {
  const kept: BeamState[] = [];
  const rest: BeamState[] = [];
  for (const st of bucket) (st.prot ? kept : rest).push(st);
  const sorted = [...rest].sort((x, y) =>
    x.proj > y.proj ? -1 : x.proj < y.proj ? 1 : (x.dd < y.dd ? -1 : x.dd > y.dd ? 1 : 0));
  let minDD: bigint | null = null;
  let lastP: bigint | null = null, lastDD: bigint | null = null, tieCount = 0;
  for (const st of sorted) {
    if (minDD === null || st.dd < minDD) {
      kept.push(st);
      minDD = st.dd; lastP = st.proj; lastDD = st.dd; tieCount = 1;
    } else if (lastP !== null && st.proj === lastP && st.dd === lastDD && tieCount < 4) {
      kept.push(st);
      tieCount += 1;
    }
  }
  return kept;
}

// Final selection from per-bucket frontiers (each array must already
// be a Pareto frontier — the beam loop maintains this incrementally):
// protected states are taken FIRST (never dropped, exempt from the
// per-bucket cap, but they do consume total width); then
// MIN_PER_BUCKET guaranteed per bucket, the rest by global
// projected-score ranking with a per-bucket cap, relaxed only if
// slots would otherwise stay empty.
function selectFromFrontiers(byBucket: Map<string, BeamState[]>, width: number): BeamState[] {
  const taken: BeamState[] = [];
  const takenSet = new Set<BeamState>();
  const takenByBucket = new Map<string, number>();
  const pool: { st: BeamState; cs: bigint; key: string }[] = [];
  const maxPerBucket = Math.max(2 * MIN_PER_BUCKET, Math.floor(width / 8));
  for (const [, frontier] of byBucket) {
    for (const st of frontier) {
      if (st.prot && !takenSet.has(st)) { taken.push(st); takenSet.add(st); }
    }
  }
  for (const [key, frontier] of byBucket) {
    const scored = frontier.filter((st) => !st.prot).map((st) => ({ st, cs: projectedScore(st), key }));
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

// Replay the incumbent schedule (from strategy.ts, the same source
// validate() loads) through the stepwise evaluator and return the
// post-step state for every step — the seeding trajectory for
// beam(). Leg selection per (step, asset) mirrors force-path: the
// first decision wins on duplicates, decisions whose candle does
// not exist are skipped. force-path on the incumbent already proves
// this replay reproduces the incumbent's fastEval result to the
// pico; the terminal replay state is that proof's endpoint. The
// skipped count (no-candle or duplicate decisions) is reported to
// the caller: if it is non-zero the replayed trajectory is NOT the
// incumbent, and beam() says so instead of seeding silently wrong.
function replayIncumbentStates(): { states: BeamState[]; skipped: number } {
  const list = loadIncumbent();
  const byStep = new Map<number, (Leg | null)[]>();
  let skipped = 0;
  for (const d of list) {
    const gi = giOfTA.get(`${d.t}|${d.a}`);
    if (gi === undefined) { skipped += 1; continue; }
    const s = stepOfGi(gi);
    let arr = byStep.get(s);
    if (arr === undefined) { arr = [null, null, null]; byStep.set(s, arr); }
    if (arr[d.a] === null) arr[d.a] = { a: d.a, act: d.act, pct: d.pct };
    else skipped += 1;
  }
  const states: BeamState[] = [];
  let st = initialState();
  for (let s = 0; s < NSTEPS; s++) {
    const filled = applyFills(st, s);
    st = applyDecisions(filled, s, byStep.get(s) ?? [null, null, null]).state;
    states.push(st);
  }
  return { states, skipped };
}

function beam(width: number, outPath: string): void {
  if (!(width >= 1)) width = 4000;
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); return; }
  console.log(`beam: width=${width} steps=${NSTEPS} minPerBucket=${MIN_PER_BUCKET} pctGrid=${PCT_GRID.length}`);
  const { states: seedStates, skipped: seedSkipped } = replayIncumbentStates();
  if (seedSkipped > 0) console.log(`  WARNING: incumbent replay skipped ${seedSkipped} decisions (no candle / duplicate) — the protected trajectory is NOT exactly the incumbent`);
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
    // Incumbent seeding (round 13): inject this step's replayed
    // incumbent state BEFORE retention, flagged protected, so the
    // frontier computation and the selection both preserve it.
    const seed = seedStates[s];
    seed.prot = true;
    addChildren([seed]);
    filterBuckets();
    frontier = selectFromFrontiers(byBucket, width);
    if ((s + 1) % 24 === 0 || s === NSTEPS - 1) {
      let bp = 0n;
      for (const st of frontier) { const cs = projectedScore(st); if (cs > bp) bp = cs; }
      if (bp > bestProxy) bestProxy = bp;
      console.log(`  beam step ${s + 1}/${NSTEPS}: ${frontier.length} states, best projected-score proxy=${btcString(bp)}`);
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
  console.log(`** round-13 BEAM best: ${txt}`);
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
  const outPath = process.argv[4] ?? R13BEAM;
  beam(width, outPath);
} else if (cmd === "force-path") {
  if (!process.argv[3]) { console.log("usage: node optimize14.ts force-path <schedule.json>"); }
  else forcePath(process.argv[3]);
} else {
  console.log(`unknown command ${cmd}`);
  console.log(`usage: node optimize14.ts validate | beam [width=4000] [outPath] | force-path <schedule.json>`);
}
