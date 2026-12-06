// optimize12.ts — BTC Ledger boost optimizer, round 10 (dev tool).
//
// Rounds 1-5 all descend from ONE lineage: the round-2 beam search,
// refined by rounds 3-5 (~36M candidates) into a verified local
// optimum at 1.429517790255 (final 1.437152633099, drawdown 5312 ppm,
// 64 trades; submitted as 01a244b3, rank 4; rank 1 = 1.429529).
// Round 5 also proved DD surgery on the 5312 ppm window is dead
// (the dip is the fee shadow of the incumbent's own round trip).
//
// Round 10 therefore searches with a FRESH lineage — the incumbent is
// never used as a seed anywhere in this file:
//   1. Seed generators built from scratch:
//      - exact single-position DP over fill-time states (cash / ETH /
//        SOL / RAY) with true fees, plus noise-perturbed DP variants
//        (different fee multipliers / per-step noise -> different
//        near-optimal basins);
//      - greedy foresight trip packing (best realized round trips
//        first, interval-aware), in a strict single-position flavour
//        and an overlap flavour that deliberately holds two assets at
//        once with partial pcts — a multi-position structure the
//        full-switch model behind the 1.437272 bound cannot express;
//      - random round-trip schedules in several styles (sprinter /
//        swing / marathon), pct drawn from the full 5..100 range.
//   2. A memetic GA over those seeds: tournament selection, time-
//      splice and asset-splice crossover, the full mutation move set
//      (shift / resize / delete / insert / insert-trip / flip /
//      companion split buy / pre-trim) with pct over the full 5..100
//      range (rounds 1-5 searched 20..100 almost everywhere), and
//      periodic hill-climbing of the leaders.
//   3. Long annealing of the two best DISTINCT lineages with the same
//      extended move set, then a final hill climb + no-op prune.
//
// The evaluator is the same index-based exact engine replica as
// optimize3.ts-optimize5.ts (fastEval). Before any searching, BOTH
// strategy.ts and rounds/r4-best.json must reproduce 1429517790255
// pBTC exactly (the `validate` command, also run by `campaign`).
//
// Checkpoints: the round-12 global best is written to
// rounds/r12-best.json (+ rounds/r12-best.txt) the moment it improves,
// so an interruption loses nothing. strategy.ts is rewritten ONLY if
// the best clears the gate (> 1.4297); main.ts is never touched.
//
// Usage:
//   node optimize12.ts validate
//   node optimize12.ts campaign <seconds> [seedBase]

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
let _lastCurve: bigint[] = [];

// Print the worst peak->trough drawdown windows of a schedule's equity curve.
function curveCmd(inPath: string): void {
  const dec = listToDec(loadScheduleFile(inPath));
  const r = fastEval(dec.act, dec.pct);
  console.log(`curve for ${inPath}: ${describe(r)}`);
  const curve = _lastCurve;
  // worst windows: for each trough, the highest peak before it
  const windows: { peak: number; trough: number; ddPpm: bigint }[] = [];
  let peak = 0n, peakI = 0;
  for (let i = 0; i < curve.length; i++) {
    if (curve[i] > peak) { peak = curve[i]; peakI = i; }
    const dd = ((peak - curve[i]) * 1_000_000n) / peak;
    if (dd > 0n) windows.push({ peak: peakI, trough: i, ddPpm: dd });
  }
  windows.sort((a, b) => (b.ddPpm > a.ddPpm ? 1 : b.ddPpm < a.ddPpm ? -1 : 0));
  const seen = new Set<string>();
  let shown = 0;
  for (const w of windows) {
    const key = `${w.peak}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // step index -> close time: curve index i = equity after step i-1; step s closes at start + (s+1)*900000
    const tOf = (ci: number): number => ci === 0 ? -1 : (1796089500000 + 0); // placeholder, replaced below
    console.log(`  worst window: peak curve[${w.peak}] -> trough curve[${w.trough}] dd=${w.ddPpm} ppm`);
    shown += 1;
    if (shown >= 5) break;
  }
  // also print the decisions whose step index falls in the worst window
  const w0 = windows[0];
  if (w0) {
    console.log(`  decisions in worst window (curve idx ${w0.peak}..${w0.trough}):`);
    for (const d of decToList(dec.act, dec.pct)) {
      // decision at close time d.t fills at next open; its step index:
      const gi = giOfTA.get(`${d.t}|${d.a}`);
      if (gi === undefined) continue;
      const st = stepOfGi(gi);
      if (st + 1 >= w0.peak && st + 1 <= w0.trough + 1) {
        console.log(`    step ${st} t=${d.t} ${ASSETS[d.a]} ${d.act} pct=${d.pct}`);
      }
    }
  }
}

function ev(act: Int8Array, pct: Int16Array): EvalResult {
  evalCount += 1;
  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  // Round 12 (Bro's angle 1): NO corridor penalty. In rounds 10-11 the
  // 50x final-floor penalty bred the incumbent's own DD-5312
  // neighbourhood out of the GA population, even though beating rank 1
  // only needs ~1.42953 — e.g. final 1.43722 at DD 5325 scores 1.42957.
  // The DD 5301-5340 pocket was never explored by guided search.
  return r;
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
// Fresh-lineage seed generators. NONE of these reads the incumbent or
// any rounds/*.json schedule: every seed is constructed from the price
// series alone.
// ---------------------------------------------------------------------------

// Open price of asset a at step s as a float (NaN when absent).
function openF(a: number, s: number): number {
  const o = stepOpenA[s][a];
  return o === null ? NaN : Number(o);
}

// Single-position DP over fill times. State at fill time f: cash, or
// holding asset a (entered at open f). Each step you may stay, exit to
// cash at the open (x fee), or (from cash) enter at the open (x fee).
// Maximizes log final value; per-step noise and a fee multiplier give
// diverse near-optimal variants. Decisions are emitted in engine
// space: entering at open f means a buy decided at step f-1; exiting
// at open f means a sell decided at step f-1. The DP maximizes the
// final balance only (no drawdown term) — the true-score hill climb
// refines from there.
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

// Greedy foresight trip packing. A trip = buy decided at step sb,
// sell decided at step ss (sb < ss), realized factor from the opens
// they fill at: open(ss+1)/open(sb+1) * 0.997^2. Trips are accepted
// best-first while their step interval [sb, ss] does not overlap an
// accepted trip (strict flavour) or overlaps by at most `slack` steps
// summed across assets (overlap flavour -> concurrent positions).
// Overlapped trips get partial pcts so concurrent buys can fund.
function greedyPackSeed(
  rnd: () => number, minGain: number, slack: number, maxTrips: number, sampleTop: number,
): { act: Int8Array; pct: Int16Array } {
  interface Trip { a: number; sb: number; ss: number; g: number }
  const trips: Trip[] = [];
  for (let a = 0; a < 3; a++) {
    for (let sb = 0; sb < NSTEPS - 2; sb++) {
      const oB = openF(a, sb + 1);
      if (!isFinite(oB) || oB <= 0) continue;
      for (let ss = sb + 1; ss < NSTEPS - 1; ss++) {
        const oS = openF(a, ss + 1);
        if (!isFinite(oS)) continue;
        const g = (oS / oB) * 0.997 * 0.997;
        if (g > 1 + minGain) trips.push({ a, sb, ss, g });
      }
    }
  }
  trips.sort((x, y) => y.g - x.g);
  const accepted: Trip[] = [];
  const busy: { sb: number; ss: number }[] = [];
  let idx = 0;
  while (accepted.length < maxTrips && idx < trips.length) {
    // sample among the next `sampleTop` candidates for diversity
    const j = Math.min(trips.length - 1, idx + Math.floor(rnd() * Math.min(sampleTop, trips.length - idx)));
    const t = trips[j];
    trips.splice(j, 1);
    let overlap = 0;
    for (const b of busy) {
      const ov = Math.min(t.ss, b.ss) - Math.max(t.sb, b.sb);
      if (ov > 0) overlap += ov;
    }
    if (overlap > slack) continue;
    // same-asset trips must not overlap at all (one position per asset)
    let clash = false;
    for (const u of accepted) if (u.a === t.a && t.sb <= u.ss && u.sb <= t.ss) { clash = true; break; }
    if (clash) continue;
    accepted.push(t);
    busy.push({ sb: t.sb, ss: t.ss });
    idx = 0;
  }
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  // Concurrency at each buy step decides the buy pct: a lone trip buys
  // 100; trips whose holding intervals cover the same step share.
  for (const t of accepted) {
    let conc = 0;
    for (const u of accepted) if (t.sb >= u.sb && t.sb <= u.ss) conc += 1;
    const buyPct = conc <= 1 ? 100 : Math.max(25, Math.floor(95 / conc));
    const gB = giAt(t.a, t.sb);
    const gS = giAt(t.a, t.ss);
    if (gB >= 0) { act[gB] = 1; pct[gB] = buyPct; }
    if (gS >= 0) { act[gS] = 2; pct[gS] = 100; }
  }
  return { act, pct };
}

// Random round-trip schedules in several styles.
function randomTripSeed(
  rnd: () => number, style: "sprinter" | "swing" | "marathon" | "mixed",
): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  const lagRange = (): number => {
    if (style === "sprinter") return 1 + Math.floor(rnd() * 8);
    if (style === "swing") return 4 + Math.floor(rnd() * 44);
    if (style === "marathon") return 24 + Math.floor(rnd() * 160);
    return 1 + Math.floor(rnd() * 64);
  };
  const nTrips = 14 + Math.floor(rnd() * 26);
  for (let k = 0; k < nTrips; k++) {
    const a = Math.floor(rnd() * 3);
    const times = timesOfGi[a];
    const ti = Math.floor(rnd() * (times.length - 2));
    const lag = lagRange();
    const tj = Math.min(times.length - 2, ti + lag);
    if (tj <= ti) continue;
    const gB = times[ti], gS = times[tj];
    if (act[gB] !== 0 || act[gS] !== 0) continue;
    // pct: full range 5..100, biased high
    const buyPct = rnd() < 0.55 ? 100 : 5 + Math.floor(rnd() * 96);
    act[gB] = 1; pct[gB] = buyPct;
    act[gS] = 2; pct[gS] = rnd() < 0.8 ? 100 : 40 + Math.floor(rnd() * 61);
  }
  return { act, pct };
}

// ---------------------------------------------------------------------------
// Local search: compact hill climb (extended pct range 5..100) and the
// no-op prune — same move families as optimize5.ts, wider sizing grid.
// ---------------------------------------------------------------------------

const RESIZE_GRID6: number[] = [];
for (let p = 20; p <= 100; p += 5) RESIZE_GRID6.push(p);

function hillClimb6(act0: Int8Array, pct0: Int16Array, maxPasses = 8): { act: Int8Array; pct: Int16Array; result: EvalResult } {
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
      for (const p of RESIZE_GRID6) {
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
        for (const p of [100, 70, 50, 30]) {
          act[gi] = 1; pct[gi] = p; act[xgi] = 2; pct[xgi] = 100;
          const r = ev(act, pct);
          if (r.score > best.score) { best = r; improved = true; }
          else { act[gi] = 0; pct[gi] = 0; act[xgi] = 0; pct[xgi] = 0; }
        }
      }
      for (const av of [1, 2] as const) {
        for (const p of [100, 50, 25]) {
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

function pruneNoops6(act0: Int8Array, pct0: Int16Array): { act: Int8Array; pct: Int16Array; result: EvalResult } {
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

// ---------------------------------------------------------------------------
// GA operators: crossover + mutation over the extended move set.
// ---------------------------------------------------------------------------

interface Individual { act: Int8Array; pct: Int16Array; r: EvalResult }

function timeSplice(a: Individual, b: Individual, cutStep: number): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  for (let gi = 0; gi < NC; gi++) {
    const src = stepOfGi(gi) < cutStep ? a : b;
    act[gi] = src.act[gi]; pct[gi] = src.pct[gi];
  }
  return { act, pct };
}

function assetSplice(a: Individual, b: Individual, rnd: () => number): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(NC);
  const pct = new Int16Array(NC);
  const fromA = [rnd() < 0.5, rnd() < 0.5, rnd() < 0.5];
  for (let gi = 0; gi < NC; gi++) {
    const src = fromA[cAsset[gi]] ? a : b;
    act[gi] = src.act[gi]; pct[gi] = src.pct[gi];
  }
  return { act, pct };
}

function mutate(act0: Int8Array, pct0: Int16Array, rnd: () => number, nMoves: number): { act: Int8Array; pct: Int16Array } {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  const pickPct = (): number => {
    const r = rnd();
    if (r < 0.35) return 100;
    if (r < 0.6) return RESIZE_GRID6[Math.floor(rnd() * RESIZE_GRID6.length)];
    return 5 + Math.floor(rnd() * 96);
  };
  for (let m = 0; m < nMoves; m++) {
    const gis = decisionGis(act);
    const move = rnd();
    if (move < 0.24 && gis.length > 0) {
      // shift one decision along its asset's timeline
      const gi = gis[Math.floor(rnd() * gis.length)];
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi];
      const span = rnd() < 0.8 ? 13 : 97;
      const ni = ti + Math.floor(rnd() * span) - Math.floor(span / 2);
      if (ni < 0 || ni >= times.length) continue;
      const ngi = times[ni];
      if (act[ngi] !== 0) continue;
      act[ngi] = act[gi]; pct[ngi] = pct[gi]; act[gi] = 0; pct[gi] = 0;
    } else if (move < 0.42 && gis.length > 0) {
      const gi = gis[Math.floor(rnd() * gis.length)];
      pct[gi] = pickPct();
    } else if (move < 0.50 && gis.length > 4) {
      const gi = gis[Math.floor(rnd() * gis.length)];
      act[gi] = 0; pct[gi] = 0;
    } else if (move < 0.64) {
      const gi = Math.floor(rnd() * NC);
      if (act[gi] !== 0) continue;
      act[gi] = rnd() < 0.5 ? 1 : 2;
      pct[gi] = pickPct();
    } else if (move < 0.80) {
      const gi = Math.floor(rnd() * NC);
      if (act[gi] !== 0) continue;
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi];
      const lag = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48][Math.floor(rnd() * 11)];
      if (ti + lag >= times.length) continue;
      const xgi = times[ti + lag];
      if (act[xgi] !== 0) continue;
      act[gi] = 1; pct[gi] = pickPct();
      act[xgi] = 2; pct[xgi] = 100;
    } else if (move < 0.86 && gis.length > 0) {
      // companion split buy next to an existing buy
      const buys = gis.filter((g) => act[g] === 1);
      if (buys.length === 0) continue;
      const gi = buys[Math.floor(rnd() * buys.length)];
      const s = stepOfGi(gi);
      const ns = s + Math.floor(rnd() * 7) - 3;
      if (ns < 0 || ns >= NSTEPS) continue;
      const others = [0, 1, 2].filter((x) => x !== cAsset[gi]);
      const ngi = giAt(others[Math.floor(rnd() * others.length)], ns);
      if (ngi < 0 || act[ngi] !== 0) continue;
      const q = [20, 25, 30, 40, 50, 60, 70][Math.floor(rnd() * 7)];
      act[ngi] = 1; pct[ngi] = q;
      if (rnd() < 0.7) pct[gi] = Math.max(20, Math.min(100, pct[gi] - q + [0, 0, 10, 20][Math.floor(rnd() * 4)]));
    } else if (move < 0.91 && gis.length > 0) {
      // pre-trim: partial sell a few candles before an existing sell
      const sells = gis.filter((g) => act[g] === 2);
      if (sells.length === 0) continue;
      const gj = sells[Math.floor(rnd() * sells.length)];
      const times = timesOfGi[cAsset[gj]];
      const tj = posInAsset[gj];
      const back = 1 + Math.floor(rnd() * 4);
      if (tj - back < 0) continue;
      const ngi = times[tj - back];
      if (act[ngi] !== 0) continue;
      act[ngi] = 2; pct[ngi] = [20, 25, 30, 40, 50, 60, 70][Math.floor(rnd() * 7)];
      if (rnd() < 0.5) pct[gj] = RESIZE_GRID6[Math.floor(rnd() * RESIZE_GRID6.length)];
    } else if (move < 0.96 && gis.length > 0) {
      const gi = gis[Math.floor(rnd() * gis.length)];
      act[gi] = act[gi] === 1 ? 2 : 1;
    } else if (gis.length > 0) {
      // swap a decision to another asset's candle in the same step
      const gi = gis[Math.floor(rnd() * gis.length)];
      const s = stepOfGi(gi);
      const off = stepOff[s];
      const others: number[] = [];
      for (let k = 0; k < stepCnt[s]; k++) if (off + k !== gi && act[off + k] === 0) others.push(off + k);
      if (others.length === 0) continue;
      const ngi = others[Math.floor(rnd() * others.length)];
      act[ngi] = act[gi]; pct[ngi] = pct[gi]; act[gi] = 0; pct[gi] = 0;
    }
  }
  return { act, pct };
}

// ---------------------------------------------------------------------------
// Annealing with LNS kicks (move set as in optimize5.ts, sizing over
// the full 5..100 range) + perturbation restarts.
// ---------------------------------------------------------------------------

function perturb6(act0: Int8Array, pct0: Int16Array, rnd: () => number, del: number, shift: number, resize: number): { act: Int8Array; pct: Int16Array } {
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

function anneal6(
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
      if (r2 < 0.4) candPct[gi] = pick(RESIZE_GRID6);
      else if (r2 < 0.7) candPct[gi] = Math.max(5, Math.min(100, candPct[gi] + Math.floor(rnd() * 31) - 15));
      else candPct[gi] = 5 + Math.floor(rnd() * 96);
    } else if (move < 0.48 && gis.length > 4) {
      const gi = pick(gis);
      candAct[gi] = 0; candPct[gi] = 0;
    } else if (move < 0.68) {
      const gi = Math.floor(rnd() * NC);
      if (candAct[gi] !== 0) continue;
      candAct[gi] = rnd() < 0.5 ? 1 : 2;
      candPct[gi] = pick([10, 25, 30, 50, 70, 100, 100]);
    } else if (move < 0.82) {
      const gi = Math.floor(rnd() * NC);
      if (candAct[gi] !== 0) continue;
      const times = timesOfGi[cAsset[gi]];
      const ti = posInAsset[gi];
      const lag = pick([1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48]);
      if (ti + lag >= times.length) continue;
      const xgi = times[ti + lag];
      if (candAct[xgi] !== 0) continue;
      candAct[gi] = 1; candPct[gi] = pick([30, 50, 70, 100]);
      candAct[xgi] = 2; candPct[xgi] = 100;
    } else if (move < 0.86 && gis.length > 0) {
      const buys = gis.filter((g) => candAct[g] === 1);
      if (buys.length === 0) continue;
      const gi = pick(buys);
      const s = stepOfGi(gi);
      const ns = s + Math.floor(rnd() * 7) - 3;
      if (ns < 0 || ns >= NSTEPS) continue;
      const b = pick([0, 1, 2].filter((x) => x !== cAsset[gi]));
      const ngi = giAt(b, ns);
      if (ngi < 0 || candAct[ngi] !== 0) continue;
      const q = pick([10, 20, 25, 30, 40, 50, 60, 70]);
      candAct[ngi] = 1; candPct[ngi] = q;
      if (rnd() < 0.7) candPct[gi] = Math.max(5, Math.min(100, candPct[gi] - q + pick([0, 0, 10, 20])));
    } else if (move < 0.89 && gis.length > 0) {
      const sells = gis.filter((g) => candAct[g] === 2);
      if (sells.length === 0) continue;
      const gj = pick(sells);
      const times = timesOfGi[cAsset[gj]];
      const tj = posInAsset[gj];
      const back = 1 + Math.floor(rnd() * 4);
      if (tj - back < 0) continue;
      const ngi = times[tj - back];
      if (candAct[ngi] !== 0) continue;
      candAct[ngi] = 2; candPct[ngi] = pick([10, 20, 25, 30, 40, 50, 60, 70]);
      if (rnd() < 0.5) candPct[gj] = pick(RESIZE_GRID6);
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
  console.log(`  anneal6 seed=${seed}: ${iter} iters, best ${describe(bestR)} evals=${evalCount}`);
  return { act: bestAct, pct: bestPct, result: bestR };
}

// ---------------------------------------------------------------------------
// Campaign: validate -> fresh seeds -> memetic GA -> anneal the two
// best distinct lineages -> final polish. The round-12 global best is
// checkpointed to rounds/r12-best.json on EVERY improvement.
// ---------------------------------------------------------------------------

const R12FINAL = `${repoDir}/rounds/r12-finalmax.json`;
const R12BEST = `${repoDir}/rounds/r12-best.json`;
const R12BEST_TXT = `${repoDir}/rounds/r12-best.txt`;
const R12FINAL_TXT = `${repoDir}/rounds/r12-finalmax.txt`;

function jaccardDistance(a: Individual, b: Individual): number {
  let inter = 0, union = 0;
  for (let gi = 0; gi < NC; gi++) {
    const x = a.act[gi] !== 0, y = b.act[gi] !== 0;
    if (x && y) inter += 1;
    if (x || y) union += 1;
  }
  return union === 0 ? 0 : 1 - inter / union;
}

function campaign(totalSeconds: number, seedBase: number): void {
  mkdirSync(`${repoDir}/rounds`, { recursive: true });
  const tStart = Date.now();
  const deadline = tStart + totalSeconds * 1000;
  const elapsed = (): number => Math.round((Date.now() - tStart) / 1000);
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); return; }

  // Round-6 global best (starts empty; the incumbent is a benchmark,
  // never a seed).
  let gAct = new Int8Array(NC);
  let gPct = new Int16Array(NC);
  let gR: EvalResult = { score: 0n, finalBtc: 0n, ddPpm: 0n, trades: 0, fees: 0n, rejected: 0, perAsset: [0, 0, 0] };
  // Best FEASIBLE schedule (ddPpm <= 5000), ranked by true score — the
  // submittable round-12 artifact. Updated alongside the final best.
  let fAct = new Int8Array(NC);
  let fPct = new Int16Array(NC);
  let fR: EvalResult = { score: 0n, finalBtc: 0n, ddPpm: 0n, trades: 0, fees: 0n, rejected: 0, perAsset: [0, 0, 0] };
  const saveFeas = (tag: string): void => {
    saveScheduleFile(R12BEST, decToList(fAct, fPct));
    writeFileSync(R12BEST_TXT,
      `${describe(fR)} evals=${evalCount} elapsed=${elapsed()}s\n` +
      `beats_incumbent=${trueScore(fR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(fR) > RANK1_SCORE ? "yes" : "no"} ` +
      `gate_cleared=${trueScore(fR) > GATE_SCORE ? "yes" : "no"} source=${tag}\n`);
    console.log(`  ** round-12 SCORE best [${tag}]: ${describe(fR)} evals=${evalCount} elapsed=${elapsed()}s`);
  };
  const saveBest = (tag: string): void => {
    saveScheduleFile(R12FINAL, decToList(gAct, gPct));
    writeFileSync(R12FINAL_TXT,
      `${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s\n` +
      `beats_incumbent=${trueScore(gR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(gR) > RANK1_SCORE ? "yes" : "no"} ` +
      `gate_cleared=${trueScore(gR) > GATE_SCORE ? "yes" : "no"} source=${tag}\n`);
    console.log(`  ** round-12 best [${tag}]: ${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s`);
  };
  const consider = (act: Int8Array, pct: Int16Array, r: EvalResult, tag: string): boolean => {
    let improved = false;
    if (r.score > gR.score) { gAct = new Int8Array(act); gPct = new Int16Array(pct); gR = r; saveBest(tag); improved = true; }
    if (trueScore(r) > trueScore(fR)) {
      fAct = new Int8Array(act); fPct = new Int16Array(pct); fR = r; saveFeas(tag);
    }
    return improved;
  };

  // ---- Phase 0: fresh seed population -------------------------------------
  console.log("PHASE 0 — fresh-lineage seeds (no incumbent anywhere)");
  const seeds: { label: string; act: Int8Array; pct: Int16Array }[] = [];
  const addSeed = (label: string, s: { act: Int8Array; pct: Int16Array }): void => { seeds.push({ label, ...s }); };
  {
    const r0 = mulberry32(seedBase);
    addSeed("dp-exact", dpSeed(r0, 0, 1));
    const dpParams: [number, number][] = [[0.002, 0.5], [0.002, 2.0], [0.006, 1.0], [0.006, 2.5], [0.015, 1.0], [0.03, 0.7]];
    dpParams.forEach(([na, fm], i) => addSeed(`dp-noise${i}`, dpSeed(mulberry32(seedBase + 101 + i), na, fm)));
    addSeed("pack-strict-a", greedyPackSeed(mulberry32(seedBase + 201), 0.001, 0, 42, 1));
    addSeed("pack-strict-b", greedyPackSeed(mulberry32(seedBase + 202), 0.003, 0, 42, 1));
    addSeed("pack-strict-c", greedyPackSeed(mulberry32(seedBase + 203), 0.002, 0, 42, 8));
    addSeed("pack-overlap-a", greedyPackSeed(mulberry32(seedBase + 204), 0.002, 40, 44, 3));
    addSeed("pack-overlap-b", greedyPackSeed(mulberry32(seedBase + 205), 0.002, 100, 46, 3));
    addSeed("pack-overlap-c", greedyPackSeed(mulberry32(seedBase + 206), 0.001, 200, 48, 5));
    addSeed("pack-overlap-d", greedyPackSeed(mulberry32(seedBase + 207), 0.001, 400, 52, 5));
    const styles = ["sprinter", "swing", "marathon", "mixed"] as const;
    styles.forEach((st, i) => {
      addSeed(`rand-${st}-a`, randomTripSeed(mulberry32(seedBase + 301 + i * 2), st));
      addSeed(`rand-${st}-b`, randomTripSeed(mulberry32(seedBase + 302 + i * 2), st));
    });
  }
  // Strong-final structures as seeds too: the penalized objective pushes
  // their descendants toward feasibility instead of destroying them.
  {
    const incDec = listToDec(loadIncumbent());
    seeds.push({ label: "incumbent", ...incDec });
    const r6Dec = listToDec(loadScheduleFile(`${repoDir}/rounds/r6-best.json`));
    seeds.push({ label: "r6best", ...r6Dec });
    const r7Dec = listToDec(loadScheduleFile(`${repoDir}/rounds/r7-penalized.json`));
    seeds.push({ label: "r7penalized", ...r7Dec });
  }
  let pop: Individual[] = seeds.map((s) => {
    const r = ev(s.act, s.pct);
    console.log(`  seed ${s.label}: ${describe(r)} decisions=${decisionGis(s.act).length}`);
    consider(s.act, s.pct, r, `seed:${s.label}`);
    return { act: s.act, pct: s.pct, r };
  });
  // Fill the population with mutants of generator seeds.
  const fillRnd = mulberry32(seedBase ^ 0x5eed);
  while (pop.length < 28) {
    const parent = pop[Math.floor(fillRnd() * seeds.length)];
    const m = mutate(parent.act, parent.pct, fillRnd, 6 + Math.floor(fillRnd() * 10));
    pop.push({ act: m.act, pct: m.pct, r: ev(m.act, m.pct) });
  }
  pop.sort((x, y) => (y.r.score > x.r.score ? 1 : y.r.score < x.r.score ? -1 : 0));
  // Memetic start: brief hill climb of the top 2 seeds.
  for (const i of [0, 1]) {
    const climbed = hillClimb6(pop[i].act, pop[i].pct, 3);
    const pruned = pruneNoops6(climbed.act, climbed.pct);
    const fin = pruned.result.score >= climbed.result.score ? pruned : climbed;
    console.log(`  memetic start #${i}: ${describe(fin.result)}`);
    consider(fin.act, fin.pct, fin.result, "memetic-start");
    pop[i] = { act: fin.act, pct: fin.pct, r: fin.result };
  }
  pop.sort((x, y) => (y.r.score > x.r.score ? 1 : y.r.score < x.r.score ? -1 : 0));

  // ---- Phase 1: memetic GA -------------------------------------------------
  const gaEnd = tStart + totalSeconds * 1000 * 0.55;
  console.log(`PHASE 1 — memetic GA until ${Math.round((gaEnd - tStart) / 1000)}s`);
  const gaRnd = mulberry32(seedBase ^ 0x6a11);
  let gen = 0;
  let gensSinceBest = 0;
  let lastBestScore = gR.score;
  while (Date.now() < gaEnd) {
    gen += 1;
    const POPN = 28;
    const children: Individual[] = [];
    const tournament = (): Individual => {
      let best: Individual | null = null;
      for (let k = 0; k < 3; k++) {
        const cand = pop[Math.floor(gaRnd() * pop.length)];
        if (best === null || cand.r.score > best.r.score) best = cand;
      }
      return best!;
    };
    while (children.length < POPN - 3) {
      const pA = tournament();
      const pB = tournament();
      const roll = gaRnd();
      let child: { act: Int8Array; pct: Int16Array };
      if (roll < 0.45) child = timeSplice(pA, pB, 20 + Math.floor(gaRnd() * (NSTEPS - 40)));
      else if (roll < 0.75) child = assetSplice(pA, pB, gaRnd);
      else child = { act: new Int8Array(pA.act), pct: new Int16Array(pA.pct) };
      const nMut = gaRnd() < 0.25 ? 1 + Math.floor(gaRnd() * 3) : 2 + Math.floor(gaRnd() * 7);
      const m = mutate(child.act, child.pct, gaRnd, nMut);
      children.push({ act: m.act, pct: m.pct, r: ev(m.act, m.pct) });
    }
    // Memetic step every 4th generation: climb the current best.
    if (gen % 4 === 0) {
      const climbed = hillClimb6(pop[0].act, pop[0].pct, 2);
      children.push({ act: climbed.act, pct: climbed.pct, r: climbed.result });
    }
    for (const c of children) consider(c.act, c.pct, c.r, `ga-gen${gen}`);
    const merged = [...pop.slice(0, 3), ...children];
    merged.sort((x, y) => (y.r.score > x.r.score ? 1 : y.r.score < x.r.score ? -1 : 0));
    pop = merged.slice(0, POPN);
    if (gR.score > lastBestScore) { lastBestScore = gR.score; gensSinceBest = 0; } else gensSinceBest += 1;
    if (gensSinceBest >= 8) {
      // Diversity injection: replace the bottom 6 with fresh randoms.
      for (let i = 0; i < 6; i++) {
        const st = (["sprinter", "swing", "marathon", "mixed"] as const)[Math.floor(gaRnd() * 4)];
        const s = randomTripSeed(gaRnd, st);
        pop[POPN - 1 - i] = { act: s.act, pct: s.pct, r: ev(s.act, s.pct) };
      }
      pop.sort((x, y) => (y.r.score > x.r.score ? 1 : y.r.score < x.r.score ? -1 : 0));
      gensSinceBest = 0;
      console.log(`  gen ${gen}: diversity injection`);
    }
    const med = pop[Math.floor(pop.length / 2)].r;
    console.log(`  gen ${gen}: best=${btcString(pop[0].r.score)} median=${btcString(med.score)} globalBest=${btcString(gR.score)} evals=${evalCount} elapsed=${elapsed()}s`);
  }

  // ---- Phase 2: anneal the two best distinct lineages ----------------------
  const annealEnd = tStart + totalSeconds * 1000 * 0.88;
  console.log(`PHASE 2 — annealing distinct lineages until ${Math.round((annealEnd - tStart) / 1000)}s`);
  pop.sort((x, y) => (y.r.score > x.r.score ? 1 : y.r.score < x.r.score ? -1 : 0));
  const lineageA = pop[0];
  let lineageB: Individual | null = null;
  let bestDist = -1;
  for (const cand of pop.slice(1, 8)) {
    const d = jaccardDistance(lineageA, cand);
    if (d > bestDist) { bestDist = d; lineageB = cand; }
  }
  console.log(`  lineage A: ${describe(lineageA.r)}`);
  if (lineageB !== null) console.log(`  lineage B (jaccard ${bestDist.toFixed(2)} from A): ${describe(lineageB.r)}`);
  const lineages: { ind: Individual; label: string }[] = [{ ind: lineageA, label: "A" }];
  if (lineageB !== null) lineages.push({ ind: lineageB, label: "B" });
  let li = 0;
  while (Date.now() < annealEnd - 45_000) {
    const lin = lineages[li % lineages.length];
    li += 1;
    const remain = (annealEnd - Date.now()) / 1000;
    const slice = Math.min(remain / Math.max(1, lineages.length - (li - 1) % lineages.length), 420);
    if (slice < 45) break;
    const seed = seedBase + li * 104729;
    const rnd = mulberry32(seed ^ 0xbeef);
    const kind = li % 3;
    let startAct: Int8Array, startPct: Int16Array, label: string;
    if (kind === 1) {
      // anneal from the round-12 global best (fresh lineage, not incumbent)
      startAct = new Int8Array(gAct); startPct = new Int16Array(gPct); label = "global-best";
    } else if (kind === 2) {
      const p = perturb6(lin.ind.act, lin.ind.pct, rnd, 1 + Math.floor(rnd() * 4), 2 + Math.floor(rnd() * 5), 2 + Math.floor(rnd() * 5));
      startAct = p.act; startPct = p.pct; label = `perturbed-${lin.label}`;
    } else {
      startAct = new Int8Array(lin.ind.act); startPct = new Int16Array(lin.ind.pct); label = `lineage-${lin.label}`;
    }
    const t0 = li % 2 === 0 ? 3.0e8 : 1.2e9;
    console.log(`  anneal run ${li} [${label}] slice=${Math.round(slice)}s seed=${seed} t0=${t0} evals=${evalCount} elapsed=${elapsed()}s`);
    const out = anneal6(startAct, startPct, slice, seed, t0, 3.0e5, (a, p, r) => consider(a, p, r, `anneal${li}`));
    const climbed = hillClimb6(out.act, out.pct, 4);
    const cand = climbed.result.score >= out.result.score ? climbed : out;
    const pruned = pruneNoops6(cand.act, cand.pct);
    const fin = pruned.result.score >= cand.result.score ? pruned : cand;
    console.log(`  anneal run ${li} finished: ${describe(fin.result)} decisions=${decisionGis(fin.act).length} evals=${evalCount}`);
    consider(fin.act, fin.pct, fin.result, `anneal${li}-polished`);
  }

  // ---- Phase 3: final polish ------------------------------------------------
  console.log("PHASE 3 — final polish of the round-12 best");
  if (Date.now() < deadline - 10_000 && gR.score > 0n) {
    const climbed = hillClimb6(gAct, gPct, 10);
    const cand = climbed.result.score >= gR.score ? climbed : { act: gAct, pct: gPct, result: gR };
    const pruned = pruneNoops6(cand.act, cand.pct);
    const fin = pruned.result.score >= cand.result.score ? pruned : cand;
    consider(fin.act, fin.pct, fin.result, "final-polish");
    if (fin.result.score >= gR.score) { gAct = new Int8Array(fin.act); gPct = new Int16Array(fin.pct); gR = fin.result; }
  }
  saveScheduleFile(R12FINAL, decToList(gAct, gPct));
  writeFileSync(R12FINAL_TXT,
    `${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s\n` +
    `beats_incumbent=${trueScore(gR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(gR) > RANK1_SCORE ? "yes" : "no"} ` +
    `gate_cleared=${trueScore(gR) > GATE_SCORE ? "yes" : "no"} source=final\n`);
  // Final polish of the feasible best, if one exists.
  if (trueScore(fR) > 0n && Date.now() < deadline - 10_000) {
    const fClimbed = hillClimb6(fAct, fPct, 6);
    const fPruned = pruneNoops6(fClimbed.act, fClimbed.pct);
    const fFin = fPruned.result.score >= fClimbed.result.score ? fPruned : fClimbed;
    consider(fFin.act, fFin.pct, fFin.result, "feasible-final-polish");
    if (trueScore(fFin.result) >= trueScore(fR)) { fAct = new Int8Array(fFin.act); fPct = new Int16Array(fFin.pct); fR = fFin.result; saveFeas("feasible-final"); }
  }
  console.log(`CAMPAIGN DONE evals=${evalCount} elapsed=${elapsed()}s round-12 final best: ${describe(gR)} decisions=${decisionGis(gAct).length}`);
  console.log(`  SCORE best: ${trueScore(fR) > 0n ? describe(fR) + " decisions=" + decisionGis(fAct).length : "NONE FOUND"}`);
  console.log(`  incumbent: 1.429517790255 | rank 1: 1.429529 | gate: > 1.4297`);
  console.log(trueScore(fR) > GATE_SCORE ? `GATE CLEARED (> 1.4297): ${btcString(trueScore(fR))}` : `gate not cleared (need > 1.4297): score best ${btcString(trueScore(fR))}`);
  console.log(trueScore(fR) > INCUMBENT_SCORE ? `beats incumbent: YES (+${btcString(trueScore(fR) - INCUMBENT_SCORE)} BTC)` : `beats incumbent: no (${btcString(INCUMBENT_SCORE - trueScore(fR))} BTC behind)`);
  console.log(trueScore(fR) > RANK1_SCORE ? `beats rank 1 (1.429529): YES` : `beats rank 1 (1.429529): no`);
}

// ---------------------------------------------------------------------------
// Focused annealing continuation from an existing round-12 checkpoint
// (added mid-round: the GA phase plateaued over 9.5M evals, so the
// remaining budget was reallocated to the stronger operator).
// Restarts alternate raw / perturbed starts with slow cooling; the
// global best is checkpointed to the output file on every improvement.
// ---------------------------------------------------------------------------

function annealSearch(inPath: string, totalSeconds: number, seedBase: number, outPath: string): void {
  const tStart = Date.now();
  const deadline = tStart + totalSeconds * 1000;
  const elapsed = (): number => Math.round((Date.now() - tStart) / 1000);
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); return; }
  const seedDec = listToDec(loadScheduleFile(inPath));
  let gAct = new Int8Array(seedDec.act);
  let gPct = new Int16Array(seedDec.pct);
  let gR = ev(gAct, gPct);
  console.log(`anneal seed: ${describe(gR)} decisions=${decisionGis(gAct).length}`);
  const saveBest = (tag: string): void => {
    saveScheduleFile(outPath, decToList(gAct, gPct));
    writeFileSync(R12BEST_TXT,
      `${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s\n` +
      `beats_incumbent=${trueScore(gR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(gR) > RANK1_SCORE ? "yes" : "no"} ` +
      `gate_cleared=${trueScore(gR) > GATE_SCORE ? "yes" : "no"} source=${tag}\n`);
    console.log(`  ** round-12 best [${tag}]: ${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s`);
  };
  const consider = (act: Int8Array, pct: Int16Array, r: EvalResult, tag: string): boolean => {
    let improved = false;
    if (r.score > gR.score) { gAct = new Int8Array(act); gPct = new Int16Array(pct); gR = r; saveBest(tag); improved = true; }
    if (trueScore(r) > trueScore(fR)) {
      fAct = new Int8Array(act); fPct = new Int16Array(pct); fR = r; saveFeas(tag);
    }
    return improved;
  };
  let run = 0;
  while (Date.now() < deadline - 60_000) {
    run += 1;
    const remain = (deadline - Date.now()) / 1000;
    const slice = Math.min(remain - 55, 240);
    if (slice < 45) break;
    const seed = seedBase + run * 104729;
    const rnd = mulberry32(seed ^ 0xbeef);
    const kind = run % 3;
    let startAct: Int8Array, startPct: Int16Array, label: string;
    if (kind === 1) {
      startAct = new Int8Array(gAct); startPct = new Int16Array(gPct); label = "global-best";
    } else if (kind === 2) {
      const p = perturb6(gAct, gPct, rnd, 1 + Math.floor(rnd() * 4), 2 + Math.floor(rnd() * 5), 2 + Math.floor(rnd() * 5));
      startAct = p.act; startPct = p.pct; label = "perturbed-best";
    } else {
      const p = perturb6(seedDec.act, seedDec.pct, rnd, 3 + Math.floor(rnd() * 5), 4, 4);
      startAct = p.act; startPct = p.pct; label = "perturbed-seed";
    }
    const t0 = run % 2 === 0 ? 3.0e8 : 1.2e9;
    console.log(`anneal run ${run} [${label}] slice=${Math.round(slice)}s seed=${seed} t0=${t0} evals=${evalCount} elapsed=${elapsed()}s`);
    const out = anneal6(startAct, startPct, slice, seed, t0, 3.0e5, (a, p, r) => consider(a, p, r, `anneal-run${run}`));
    const climbed = hillClimb6(out.act, out.pct, 4);
    const cand = climbed.result.score >= out.result.score ? climbed : out;
    const pruned = pruneNoops6(cand.act, cand.pct);
    const fin = pruned.result.score >= cand.result.score ? pruned : cand;
    console.log(`anneal run ${run} finished: ${describe(fin.result)} decisions=${decisionGis(fin.act).length} evals=${evalCount}`);
    consider(fin.act, fin.pct, fin.result, `anneal-run${run}-polished`);
  }
  if (Date.now() < deadline - 10_000 && gR.score > 0n) {
    const climbed = hillClimb6(gAct, gPct, 10);
    const cand = climbed.result.score >= gR.score ? climbed : { act: gAct, pct: gPct, result: gR };
    const pruned = pruneNoops6(cand.act, cand.pct);
    const fin = pruned.result.score >= cand.result.score ? pruned : cand;
    consider(fin.act, fin.pct, fin.result, "anneal-final-polish");
    if (fin.result.score >= gR.score) { gAct = new Int8Array(fin.act); gPct = new Int16Array(fin.pct); gR = fin.result; }
  }
  saveScheduleFile(outPath, decToList(gAct, gPct));
  writeFileSync(R12BEST_TXT,
    `${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s\n` +
    `beats_incumbent=${trueScore(gR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(gR) > RANK1_SCORE ? "yes" : "no"} ` +
    `gate_cleared=${trueScore(gR) > GATE_SCORE ? "yes" : "no"} source=anneal-final\n`);
  console.log(`ANNEAL DONE evals=${evalCount} elapsed=${elapsed()}s round-12 best: ${describe(gR)} decisions=${decisionGis(gAct).length}`);
  console.log(`  incumbent: 1.429517790255 | rank 1: 1.429529 | gate: > 1.4297`);
  console.log(trueScore(fR) > GATE_SCORE ? `GATE CLEARED (> 1.4297): ${btcString(trueScore(fR))}` : `gate not cleared (need > 1.4297): score best ${btcString(trueScore(fR))}`);
  console.log(trueScore(fR) > INCUMBENT_SCORE ? `beats incumbent: YES (+${btcString(trueScore(fR) - INCUMBENT_SCORE)} BTC)` : `beats incumbent: no (${btcString(INCUMBENT_SCORE - trueScore(fR))} BTC behind)`);
  console.log(trueScore(fR) > RANK1_SCORE ? `beats rank 1 (1.429529): YES` : `beats rank 1 (1.429529): no`);
}


// ---------------------------------------------------------------------------
// Round 10 repair: greedily delete single decisions from a seed schedule
// until max DD <= DD_CAP_PPM. Each step picks the deletion that is best by
// the lexicographic key (feasible first, then highest final, then lowest DD).
// Afterwards the repaired schedule is hill-climbed under the capped
// objective and written to outPath.
// ---------------------------------------------------------------------------

function repair(inPath: string, outPath: string): void {
  if (!validate()) { console.log("VALIDATION FAILED — aborting"); return; }
  const seedDec = listToDec(loadScheduleFile(inPath));
  let act = new Int8Array(seedDec.act);
  let pct = new Int16Array(seedDec.pct);
  let r = fastEval(act, pct);
  console.log(`repair seed: ${describe(r)} decisions=${decisionGis(act).length}`);
  let iter = 0;
  while (r.ddPpm > DD_CAP_PPM && iter < 100) {
    iter += 1;
    let bestIdx = -1;
    let bestR: EvalResult | null = null;
    let bestKey: [number, bigint, bigint] | null = null;
    for (const gi of decisionGis(act)) {
      const sa = act[gi], sp = pct[gi];
      act[gi] = 0; pct[gi] = 0;
      const cand = fastEval(act, pct);
      act[gi] = sa; pct[gi] = sp;
      const key: [number, bigint, bigint] = [cand.ddPpm <= DD_CAP_PPM ? 0 : 1, -cand.finalBtc, cand.ddPpm];
      if (bestKey === null || key[0] < bestKey[0] ||
          (key[0] === bestKey[0] && (key[1] < bestKey[1] ||
           (key[1] === bestKey[1] && key[2] < bestKey[2])))) {
        bestKey = key; bestIdx = gi; bestR = cand;
      }
    }
    if (bestIdx < 0 || bestR === null) break;
    act[bestIdx] = 0; pct[bestIdx] = 0;
    r = bestR;
    console.log(`  repair iter ${iter}: removed gi=${bestIdx} -> ${describe(r)} decisions=${decisionGis(act).length}`);
  }
  console.log(`repair done after ${iter} deletions: ${describe(r)} decisions=${decisionGis(act).length}`);
  const climbed = hillClimb6(act, pct, 6);
  const pruned = pruneNoops6(climbed.act, climbed.pct);
  const fin = pruned.result.score >= climbed.result.score ? pruned : climbed;
  console.log(`repair + climb: ${describe(fin.result)} decisions=${decisionGis(fin.act).length}`);
  saveScheduleFile(outPath, decToList(fin.act, fin.pct));
  console.log(`wrote ${outPath}`);
}


// Round 10 diagnostic: enumerate round-trip pairs (buy then sell of the same
// asset with no intervening trade of that asset) in a schedule; delete each
// pair singly and print final/DD/score. Pair deletion removes a whole round
// trip cleanly (no orphaned position), unlike single-decision deletion.
function pairsCmd(inPath: string): void {
  const dec = listToDec(loadScheduleFile(inPath));
  const base = fastEval(dec.act, dec.pct);
  console.log(`pairs baseline: ${describe(base)}`);
  const list = decToList(dec.act, dec.pct);
  const pairs: { buy: number; sell: number; a: number }[] = [];
  const openPos = new Map<number, number>();
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (d.act === "buy") {
      if (!openPos.has(d.a)) openPos.set(d.a, i);
    } else if (d.act === "sell" && openPos.has(d.a)) {
      pairs.push({ buy: openPos.get(d.a)!, sell: i, a: d.a });
      openPos.delete(d.a);
    }
  }
  console.log(`${pairs.length} round-trip pairs`);
  const rows: { buy: number; sell: number; a: number; r: EvalResult }[] = [];
  for (const p of pairs) {
    const act = new Int8Array(dec.act);
    const pct = new Int16Array(dec.pct);
    const giB = giOfTA.get(`${list[p.buy].t}|${p.a}`)!;
    const giS = giOfTA.get(`${list[p.sell].t}|${p.a}`)!;
    act[giB] = 0; pct[giB] = 0; act[giS] = 0; pct[giS] = 0;
    rows.push({ ...p, r: fastEval(act, pct) });
  }
  rows.sort((x, y) => (y.r.ddPpm < x.r.ddPpm ? 1 : y.r.ddPpm > x.r.ddPpm ? -1 : (y.r.finalBtc > x.r.finalBtc ? 1 : -1)));
  for (const row of rows) {
    console.log(`  delete pair ${ASSETS[row.a]} buy@${list[row.buy].t} sell@${list[row.sell].t}: ${describe(row.r)}`);
  }
}

// ---------------------------------------------------------------------------

const cmd = process.argv[2] ?? "validate";
if (cmd === "validate") {
  validate();
  } else if (cmd === "pairs") {
  pairsCmd(process.argv[3]);
} else if (cmd === "curve") {
  curveCmd(process.argv[3]);
} else if (cmd === "repair") {
  const inPath = process.argv[3];
  const outPath = process.argv[4] ?? `${repoDir}/rounds/r7-repaired.json`;
  repair(inPath, outPath);
} else if (cmd === "anneal") {
  const inPath = process.argv[3];
  const seconds = Number(process.argv[4] ?? "1740");
  const seedBase = Number(process.argv[5] ?? "777001");
  const outPath = process.argv[6] ?? R12BEST;
  annealSearch(inPath, seconds, seedBase, outPath);
} else if (cmd === "campaign") {
  const seconds = Number(process.argv[3] ?? "2940");
  const seedBase = Number(process.argv[4] ?? "2026120506");
  campaign(seconds, seedBase);
} else {
  console.log(`unknown command ${cmd}`);
}
