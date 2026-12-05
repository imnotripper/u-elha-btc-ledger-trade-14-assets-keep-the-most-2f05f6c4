// optimize3.ts — BTC Ledger boost optimizer, round 3 (dev tool).
//
// Round 2 (optimize2.ts) reached 1.426249363835 with ~1.99M scored
// candidates. The practice leaders cluster at 1.4292–1.4295 with
// FEWER trades (48–49) than our 54. This round runs a much deeper
// annealing campaign seeded from the incumbent 54-order schedule:
//
//   - fastEval: an index-based exact replica of the house engine
//     (flat candle arrays, per-candle decision arrays instead of
//     string-keyed maps), self-tested against the reference runG
//     copied verbatim from optimize2.ts on hundreds of random
//     schedules, and validated to reproduce the incumbent's grade
//     (1426249363835 pBTC) to the pBTC before any searching.
//   - campaign: repeated fixed-seed annealing restarts — from the
//     incumbent, from perturbed copies of the running best, and from
//     prune-to-~49-decision variants (the leaders' profile) — with
//     geometric cooling, LNS window kicks, and hill-climb finishes,
//     checkpointing the best schedule to /tmp/r3/best.json whenever
//     it improves.
//
// Usage:
//   node optimize3.ts selftest
//   node optimize3.ts validate
//   node optimize3.ts campaign <seconds> [seedBase]
//   node optimize3.ts polish <in.json> [out.json]
//   node optimize3.ts eval <in.json>

import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";

const UNIT = 1_000_000_000_000n;
const START_BTC = 1_000_000_000_000n;
const STEP_MS = 900_000;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
const AIDX = new Map<string, number>(ASSETS.map((a, i) => [a, i]));
const INCUMBENT_SCORE = 1_426_249_363_835n;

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
// Reference evaluator: runG copied verbatim from optimize2.ts.
// ---------------------------------------------------------------------------

interface GDecision { t: number; a: number; act: "buy" | "sell"; pct: number }
interface EvalResult {
  score: bigint; finalBtc: bigint; ddPpm: bigint; trades: number;
  fees: bigint; rejected: number; perAsset: [number, number, number];
}

function decisionsToMap(list: GDecision[]): Map<string, GDecision> {
  const m = new Map<string, GDecision>();
  for (const d of list) m.set(`${d.t}|${d.a}`, d);
  return m;
}

function runG(steps: QCandle[][], decisions: Map<string, GDecision>): EvalResult {
  let btc = START_BTC;
  const qty = [0n, 0n, 0n];
  const latest: (bigint | null)[] = [null, null, null];
  let pending: { a: number; side: "buy" | "sell"; spend: bigint; qty: bigint }[] = [];
  let trades = 0;
  let fees = 0n;
  let rejected = 0;
  const perAsset: [number, number, number] = [0, 0, 0];
  const equity = (): bigint => {
    let e = btc;
    for (let a = 0; a < 3; a++) if (qty[a] > 0n && latest[a] !== null) e += value(qty[a], latest[a]!);
    return e;
  };
  const curve: bigint[] = [START_BTC];
  for (const step of steps) {
    const openOf = new Map(step.map((cd) => [cd.a, cd.o]));
    const still: typeof pending = [];
    for (const p of pending) {
      const open = openOf.get(p.a);
      if (open === undefined) continue;
      if (p.side === "buy") {
        const got = (afterFee(p.spend) * UNIT) / open;
        if (got > 0n) {
          fees += p.spend - afterFee(p.spend);
          btc -= p.spend; qty[p.a] += got; trades += 1; perAsset[p.a] += 1;
        } else rejected += 1;
      } else {
        const gross = value(p.qty, open);
        fees += gross - afterFee(gross);
        btc += afterFee(gross);
        qty[p.a] -= p.qty;
        trades += 1; perAsset[p.a] += 1;
      }
    }
    pending = still;
    for (const cd of step) {
      latest[cd.a] = cd.c;
      const dec = decisions.get(`${cd.t}|${cd.a}`);
      if (dec === undefined) continue;
      const e = equity();
      const sized = (e * BigInt(dec.pct)) / 100n;
      if (dec.act === "buy") {
        const committed = pending.filter((p) => p.side === "buy").reduce((s, p) => s + p.spend, 0n);
        if (sized > btc - committed || sized <= 0n) { rejected += 1; continue; }
        pending.push({ a: cd.a, side: "buy", spend: sized, qty: 0n });
      } else {
        const held = qty[cd.a];
        const promised = pending.filter((p) => p.side === "sell" && p.a === cd.a).reduce((s, p) => s + p.qty, 0n);
        let q = (sized * UNIT) / cd.c;
        if (q >= held) q = held;
        if (q > held - promised) q = held - promised;
        if (q <= 0n) { rejected += 1; continue; }
        pending.push({ a: cd.a, side: "sell", spend: 0n, qty: q });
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
  for (const e of curve) {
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

// ---------------------------------------------------------------------------
// Flat candle layout + fast index-based evaluator.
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
const stepOpenA: (bigint | null)[][] = []; // per step, per asset: open or null
{
  let gi = 0;
  for (let s = 0; s < NSTEPS; s++) {
    const row: (bigint | null)[] = [null, null, null];
    for (const cd of steps[s]) {
      cAsset[gi] = cd.a; cOpen[gi] = cd.o; cClose[gi] = cd.c; cT[gi] = cd.t;
      row[cd.a] = cd.o;
      gi += 1;
    }
    stepOpenA.push(row);
  }
}
// Per-asset chronological candle lists (global indices) + position lookup.
const timesOfGi: number[][] = [[], [], []];
const posInAsset = new Int32Array(NC);
for (let gi = 0; gi < NC; gi++) {
  const a = cAsset[gi];
  posInAsset[gi] = timesOfGi[a].length;
  timesOfGi[a].push(gi);
}
const giOfTA = new Map<string, number>();
for (let gi = 0; gi < NC; gi++) giOfTA.set(`${cT[gi]}|${cAsset[gi]}`, gi);

// Scratch state for fastEval (single-threaded, non-reentrant use only).
const _qty = [0n, 0n, 0n];
const _latest: (bigint | null)[] = [null, null, null];
const _curve = new Array<bigint>(NSTEPS + 2);
const _pA = new Int8Array(8);
const _pSide = new Int8Array(8); // 1 buy, 2 sell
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
  let pN = 0; // pending count, emptied every step like the reference
  _curve[0] = START_BTC;
  let ci = 1;
  const equity = (): bigint => {
    let e = btc;
    for (let a = 0; a < 3; a++) if (_qty[a] > 0n && _latest[a] !== null) e += value(_qty[a], _latest[a]!);
    return e;
  };
  for (let s = 0; s < NSTEPS; s++) {
    // Fill pending orders at this step's opens, in decision order.
    const opens = stepOpenA[s];
    for (let i = 0; i < pN; i++) {
      const a = _pA[i];
      const open = opens[a];
      if (open === null) continue; // no candle this step: order dropped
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
    // Decisions, in step candle order.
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

// ---------------------------------------------------------------------------
// Schedule <-> decision-array conversion, incumbent parsing, IO.
// ---------------------------------------------------------------------------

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

function loadIncumbent3(): GDecision[] {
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

// Deterministic PRNG (mulberry32), same family as optimize2.ts.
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

// ---------------------------------------------------------------------------
// Self-test: fastEval must equal runG exactly on random schedules.
// ---------------------------------------------------------------------------

function selftest(): boolean {
  const rnd = mulberry32(987654321);
  const pctChoices = [20, 25, 30, 40, 50, 60, 70, 80, 90, 95, 100];
  let ok = true;
  for (let trial = 0; trial < 300; trial++) {
    const n = Math.floor(rnd() * 90);
    const used = new Set<number>();
    const list: GDecision[] = [];
    for (let i = 0; i < n; i++) {
      const gi = Math.floor(rnd() * NC);
      if (used.has(gi)) continue;
      used.add(gi);
      list.push({ t: cT[gi], a: cAsset[gi], act: rnd() < 0.5 ? "buy" : "sell", pct: pctChoices[Math.floor(rnd() * pctChoices.length)] });
    }
    const ref = runG(steps, decisionsToMap(list));
    const { act, pct } = listToDec(list);
    const fast = fastEval(act, pct);
    if (ref.score !== fast.score || ref.finalBtc !== fast.finalBtc || ref.trades !== fast.trades ||
        ref.fees !== fast.fees || ref.rejected !== fast.rejected || ref.ddPpm !== fast.ddPpm) {
      console.log(`MISMATCH trial ${trial}: ref ${describe(ref)} vs fast ${describe(fast)}`);
      ok = false;
      break;
    }
  }
  console.log(ok ? "SELFTEST OK — fastEval == runG on 300 random schedules" : "SELFTEST FAILED");
  // Speed benchmark.
  const inc = loadIncumbent3();
  const { act, pct } = listToDec(inc);
  const t0 = Date.now();
  let n = 0;
  while (Date.now() - t0 < 3000) { fastEval(act, pct); n += 1; }
  console.log(`fastEval speed: ${Math.round(n / 3)} evals/sec`);
  return ok;
}

// ---------------------------------------------------------------------------
// Hill climbing on decision arrays (fastEval), round-2 move set.
// ---------------------------------------------------------------------------

const RESIZE_GRID = [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];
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

function hillClimb(act0: Int8Array, pct0: Int16Array, maxPasses = 40): { act: Int8Array; pct: Int16Array; result: EvalResult } {
  const act = new Int8Array(act0);
  const pct = new Int16Array(pct0);
  let best = ev(act, pct);
  let improved = true;
  let passes = 0;
  while (improved && passes < maxPasses) {
    improved = false;
    passes += 1;
    // Shift each decision along its asset's candles.
    for (const gi of decisionGis(act)) {
      const a = cAsset[gi];
      const times = timesOfGi[a];
      const ti = posInAsset[gi];
      for (const delta of [-8, -6, -4, -3, -2, -1, 1, 2, 3, 4, 6, 8]) {
        const ni = ti + delta;
        if (ni < 0 || ni >= times.length) continue;
        const ngi = times[ni];
        if (act[ngi] !== 0) continue;
        const svAct = act[gi], svPct = pct[gi];
        act[ngi] = svAct; pct[ngi] = svPct; act[gi] = 0; pct[gi] = 0;
        const r = ev(act, pct);
        if (r.score > best.score) { best = r; improved = true; }
        else { act[gi] = svAct; pct[gi] = svPct; act[ngi] = 0; pct[ngi] = 0; }
      }
    }
    // Delete each decision.
    for (const gi of decisionGis(act)) {
      const svAct = act[gi], svPct = pct[gi];
      act[gi] = 0; pct[gi] = 0;
      const r = ev(act, pct);
      if (r.score > best.score) { best = r; improved = true; }
      else { act[gi] = svAct; pct[gi] = svPct; }
    }
    // Resize each decision.
    for (const gi of decisionGis(act)) {
      for (const p of RESIZE_GRID) {
        if (p === pct[gi]) continue;
        const sv = pct[gi];
        pct[gi] = p;
        const r = ev(act, pct);
        if (r.score > best.score) { best = r; improved = true; }
        else pct[gi] = sv;
      }
    }
    // Swap asset (same step, another asset's candle).
    for (const gi of decisionGis(act)) {
      const s = Math.floor(gi / 1); // step found via stepOf below
      void s;
      const stepIdx = stepOfGi(gi);
      const off = stepOff[stepIdx];
      for (let k = 0; k < stepCnt[stepIdx]; k++) {
        const ngi = off + k;
        if (ngi === gi || act[ngi] !== 0) continue;
        const svAct = act[gi], svPct = pct[gi];
        act[ngi] = svAct; pct[ngi] = svPct; act[gi] = 0; pct[gi] = 0;
        const r = ev(act, pct);
        if (r.score > best.score) { best = r; improved = true; }
        else { act[gi] = svAct; pct[gi] = svPct; act[ngi] = 0; pct[ngi] = 0; }
      }
    }
    // Pair shift: a buy and the next sell of the same asset move together.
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
        for (const delta of [-4, -2, -1, 1, 2, 4]) {
          if (ti + delta < 0 || tj + delta >= times.length) continue;
          const ni = times[ti + delta], nj = times[tj + delta];
          if (act[ni] !== 0 || act[nj] !== 0) continue;
          const sa = act[gi], sp = pct[gi], sb = act[gj], sq = pct[gj];
          act[ni] = sa; pct[ni] = sp; act[nj] = sb; pct[nj] = sq; act[gi] = 0; pct[gi] = 0; act[gj] = 0; pct[gj] = 0;
          const r = ev(act, pct);
          if (r.score > best.score) { best = r; improved = true; }
          else { act[gi] = sa; pct[gi] = sp; act[gj] = sb; pct[gj] = sq; act[ni] = 0; pct[ni] = 0; act[nj] = 0; pct[nj] = 0; }
        }
      }
    }
    // Insert round trips and singles (coarser than round 2: every candle).
    for (let gi = 0; gi < NC; gi++) {
      if (act[gi] !== 0) continue;
      const a = cAsset[gi];
      const times = timesOfGi[a];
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
    console.log(`  climb pass ${passes}: score=${btcString(best.score)} decisions=${decisionGis(act).length} evals=${evalCount}`);
  }
  return { act, pct, result: best };
}

function stepOfGi(gi: number): number {
  // Binary search over stepOff.
  let lo = 0, hi = NSTEPS - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (stepOff[mid] <= gi) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Annealing on decision arrays with LNS window kicks.
// ---------------------------------------------------------------------------

function anneal(
  act0: Int8Array, pct0: Int16Array, seconds: number, seed: number,
  t0temp = 1.2e9, t1temp = 1.5e6,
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
  const candAct = new Int8Array(NC);
  const candPct = new Int16Array(NC);
  while (Date.now() < deadline) {
    iter += 1;
    sinceImprove += 1;
    if (sinceImprove > 25_000) {
      // LNS kick: return to best, delete a small window of decisions.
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
      // shift (small or large)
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
      // resize
      const gi = pick(gis);
      const r2 = rnd();
      if (r2 < 0.4) candPct[gi] = pick(RESIZE_GRID);
      else if (r2 < 0.7) candPct[gi] = Math.max(20, Math.min(100, candPct[gi] + Math.floor(rnd() * 31) - 15));
      else candPct[gi] = 20 + Math.floor(rnd() * 81);
    } else if (move < 0.48 && gis.length > 4) {
      const gi = pick(gis);
      candAct[gi] = 0; candPct[gi] = 0;
    } else if (move < 0.68) {
      // insert single
      const gi = Math.floor(rnd() * NC);
      if (candAct[gi] !== 0) continue;
      candAct[gi] = rnd() < 0.5 ? 1 : 2;
      candPct[gi] = pick([30, 50, 70, 100, 100]);
    } else if (move < 0.82) {
      // insert round trip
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
      // pair shift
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
    } else if (gis.length > 0) {
      // swap asset within the step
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
      }
    }
  }
  console.log(`  anneal seed=${seed}: ${iter} iters, best ${describe(bestR)} evals=${evalCount}`);
  return { act: bestAct, pct: bestPct, result: bestR };
}

// Prune decisions that change nothing (score, final and trades identical).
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
// Campaign: deep annealing restarts with checkpointing.
// ---------------------------------------------------------------------------

const R3DIR = "/tmp/r3";

function campaign(totalSeconds: number, seedBase: number): void {
  mkdirSync(R3DIR, { recursive: true });
  const inc = loadIncumbent3();
  const incDec = listToDec(inc);
  const incR = ev(incDec.act, incDec.pct);
  console.log(`incumbent: ${describe(incR)} decisions=${inc.length}`);
  if (incR.score !== INCUMBENT_SCORE) { console.log("INCUMBENT VALIDATION FAILED — aborting campaign"); return; }
  console.log("incumbent validation OK");

  // Resume from a checkpoint if one exists and beats the incumbent.
  let gAct = new Int8Array(incDec.act);
  let gPct = new Int16Array(incDec.pct);
  let gR = incR;
  try {
    const prev = loadScheduleFile(`${R3DIR}/best.json`);
    const pd = listToDec(prev);
    const pr = ev(pd.act, pd.pct);
    if (pr.score > gR.score) { gAct = pd.act; gPct = pd.pct; gR = pr; console.log(`resumed checkpoint: ${describe(pr)}`); }
  } catch { /* no checkpoint yet */ }

  const saveBest = (r: EvalResult): void => {
    saveScheduleFile(`${R3DIR}/best.json`, decToList(gAct, gPct));
    writeFileSync(`${R3DIR}/best.txt`, `${describe(r)} evals=${evalCount}\n`);
    console.log(`  ** new global best: ${describe(r)} evals=${evalCount}`);
  };

  const deadline = Date.now() + totalSeconds * 1000;
  let restart = 0;
  while (Date.now() < deadline) {
    restart += 1;
    const remain = (deadline - Date.now()) / 1000;
    const slice = Math.min(remain, restart === 1 ? 300 : 200);
    if (slice < 45) break;
    const seed = seedBase + restart * 7919;
    const rnd = mulberry32(seed ^ 0x5eed);
    const kind = restart % 4;
    let startAct: Int8Array, startPct: Int16Array, label: string;
    if (kind === 1) {
      startAct = new Int8Array(incDec.act); startPct = new Int16Array(incDec.pct);
      label = "incumbent";
    } else if (kind === 2) {
      const p = perturb(gAct, gPct, rnd, 1 + Math.floor(rnd() * 4), 2 + Math.floor(rnd() * 4), 2 + Math.floor(rnd() * 4));
      startAct = p.act; startPct = p.pct; label = "perturbed-best";
    } else if (kind === 3) {
      // Prune toward the leaders' ~48-49 decision profile, brief climb, anneal.
      const target = 48 + Math.floor(rnd() * 2);
      const src = rnd() < 0.5 ? { act: gAct, pct: gPct } : incDec;
      const p = { act: new Int8Array(src.act), pct: new Int16Array(src.pct) };
      while (decisionGis(p.act).length > target) {
        const gis = decisionGis(p.act);
        const gi = gis[Math.floor(rnd() * gis.length)];
        p.act[gi] = 0; p.pct[gi] = 0;
      }
      const climbed = hillClimb(p.act, p.pct, 3);
      startAct = climbed.act; startPct = climbed.pct; label = `pruned-to-${target}+climb(${btcString(climbed.result.score)})`;
    } else {
      const p = perturb(incDec.act, incDec.pct, rnd, 5 + Math.floor(rnd() * 4), 4, 4);
      startAct = p.act; startPct = p.pct; label = "perturbed-incumbent";
    }
    console.log(`restart ${restart} [${label}] slice=${Math.round(slice)}s seed=${seed} evals=${evalCount}`);
    const t0 = 1.2e9 * (0.7 + rnd() * 0.8);
    const out = anneal(startAct, startPct, slice, seed, t0, 1.5e6);
    // Finish: climb + prune; keep whichever is better.
    const climbed = hillClimb(out.act, out.pct, 12);
    const cand = climbed.result.score >= out.result.score ? climbed : out;
    const pruned = pruneNoops(cand.act, cand.pct);
    const fin = pruned.result.score >= cand.result.score ? pruned : cand;
    console.log(`restart ${restart} finished: ${describe(fin.result)} decisions=${decisionGis(fin.act).length} evals=${evalCount}`);
    if (fin.result.score > gR.score) {
      gAct = fin.act; gPct = fin.pct; gR = fin.result;
      saveBest(gR);
    }
  }
  console.log(`CAMPAIGN DONE evals=${evalCount} best: ${describe(gR)} decisions=${decisionGis(gAct).length}`);
  saveScheduleFile(`${R3DIR}/best.json`, decToList(gAct, gPct));
  writeFileSync(`${R3DIR}/best.txt`, `${describe(gR)} evals=${evalCount}\n`);
}

// ---------------------------------------------------------------------------

const cmd = process.argv[2] ?? "validate";
if (cmd === "selftest") {
  selftest();
} else if (cmd === "validate") {
  const inc = loadIncumbent3();
  const ref = runG(steps, decisionsToMap(inc));
  const { act, pct } = listToDec(inc);
  const fast = fastEval(act, pct);
  console.log(`incumbent: ${inc.length} decisions`);
  console.log(`runG:      ${describe(ref)}`);
  console.log(`fastEval:  ${describe(fast)}`);
  console.log(`expected:  score=1.426249363835 final=1.433936471209 ddPpm=5360 trades=54 rejected=0`);
  console.log(ref.score === INCUMBENT_SCORE && fast.score === INCUMBENT_SCORE
    ? "VALIDATION OK — both evaluators reproduce the incumbent grade to the pBTC"
    : "VALIDATION FAILED");
} else if (cmd === "eval") {
  const list = loadScheduleFile(process.argv[3]);
  const { act, pct } = listToDec(list);
  console.log(describe(fastEval(act, pct)));
} else if (cmd === "polish") {
  const list = loadScheduleFile(process.argv[3]);
  const out = process.argv[4] ?? "/tmp/r3-polished.json";
  const { act, pct } = listToDec(list);
  console.log(`start: ${describe(ev(act, pct))}`);
  const climbed = hillClimb(act, pct);
  const pruned = pruneNoops(climbed.act, climbed.pct);
  const fin = pruned.result.score >= climbed.result.score ? pruned : climbed;
  console.log(`polish: ${describe(fin.result)} decisions=${decisionGis(fin.act).length} evals=${evalCount}`);
  saveScheduleFile(out, decToList(fin.act, fin.pct));
  console.log(`wrote ${out}`);
} else if (cmd === "campaign") {
  const seconds = Number(process.argv[3] ?? "1800");
  const seedBase = Number(process.argv[4] ?? "20261205");
  campaign(seconds, seedBase);
} else {
  console.log(`unknown command ${cmd}`);
}
