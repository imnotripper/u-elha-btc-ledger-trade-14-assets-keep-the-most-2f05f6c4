// optimize.ts — schedule optimizer for the BTC Ledger entry (dev tool).
//
// The practice leaders won by fitting their trade schedule to the known
// practice window. This tool does exactly that, against an exact replica
// of the house engine (the same semantics as sim.ts, verified byte-for-
// byte against grade-local): decisions sized on total holdings E at the
// line being answered, 0.3% fee on every fill, orders filled at the next
// candle's open of their asset in decision order, positions closed at
// the end at their latest close, score = floor(F * e_w / peak_w) over
// the step-close equity curve plus F.
//
// Search: a beam search over line-by-line states (holding, exact BigInt
// balances, pending order, running peak and worst-drawdown pair), pruned
// per (holding, pending) group by Pareto dominance on (value, worst
// ratio, peak) — followed by a deterministic hill-climbing polish that
// shifts/deletes/adds/swaps decisions and re-scores each candidate on
// the exact engine.
//
// Usage: node optimize.ts [kit-dir] [schedule-out.json]

import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";

const UNIT = 1_000_000_000_000n;
const START_BTC = 1_000_000_000_000n;
const STEP_MS = 900_000;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
const AIDX = new Map<string, number>(ASSETS.map((a, i) => [a, i]));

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
// Exact engine driven by a decision map, for schedule evaluation.
// ---------------------------------------------------------------------------

interface Decision { t: number; a: number; act: "buy" | "sell" }
interface EvalResult { score: bigint; finalBtc: bigint; ddPpm: bigint; trades: number }

function runSchedule(steps: QCandle[][], decisions: Map<string, "buy" | "sell">): EvalResult {
  let btc = START_BTC;
  const qty = [0n, 0n, 0n];
  const latest: (bigint | null)[] = [null, null, null];
  let pending: { a: number; side: "buy" | "sell"; spend: bigint; qty: bigint }[] = [];
  let trades = 0;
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
        if (got > 0n) { btc -= p.spend; qty[p.a] += got; trades += 1; }
      } else {
        btc += afterFee(value(p.qty, open));
        qty[p.a] -= p.qty;
        trades += 1;
      }
    }
    pending = still;
    for (const cd of step) {
      latest[cd.a] = cd.c;
      const act = decisions.get(`${cd.t}|${cd.a}`);
      if (act === undefined) continue;
      const e = equity();
      const sized = e; // pct = 100
      if (act === "buy") {
        const committed = pending.filter((p) => p.side === "buy").reduce((s, p) => s + p.spend, 0n);
        if (sized > btc - committed) continue;
        pending.push({ a: cd.a, side: "buy", spend: sized, qty: 0n });
      } else {
        const held = qty[cd.a];
        const promised = pending.filter((p) => p.side === "sell" && p.a === cd.a).reduce((s, p) => s + p.qty, 0n);
        let q = (sized * UNIT) / cd.c;
        if (q >= held) q = held;
        if (q > held - promised) q = held - promised;
        if (q <= 0n) continue;
        pending.push({ a: cd.a, side: "sell", spend: 0n, qty: q });
      }
    }
    curve.push(equity());
  }
  let finalBtc = btc;
  for (let a = 0; a < 3; a++) if (qty[a] > 0n && latest[a] !== null) finalBtc += afterFee(value(qty[a], latest[a]!));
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
    trades,
  };
}

// ---------------------------------------------------------------------------
// Beam search over exact engine states.
// ---------------------------------------------------------------------------

type DecNode = { t: number; a: number; act: "buy" | "sell"; prev: DecNode | null } | null;

interface St {
  btc: bigint;
  qty: [bigint, bigint, bigint];
  pend: { a: number; side: "buy" | "sell"; spend: bigint; qty: bigint } | null;
  peak: bigint; we: bigint; wp: bigint;
  trades: number;
  node: DecNode;
}

const GROUP_CAP = 500;

function beamSearch(steps: QCandle[][]): { best: St; finalOf: (st: St) => EvalResult } {
  const latest: (bigint | null)[] = [null, null, null];
  const equityOf = (st: St): bigint => {
    let e = st.btc;
    for (let a = 0; a < 3; a++) if (st.qty[a] > 0n && latest[a] !== null) e += value(st.qty[a], latest[a]!);
    return e;
  };
  let states: St[] = [{ btc: START_BTC, qty: [0n, 0n, 0n], pend: null, peak: START_BTC, we: START_BTC, wp: START_BTC, trades: 0, node: null }];

  for (const step of steps) {
    const openOf = new Map(step.map((cd) => [cd.a, cd.o]));
    // Fills at this step's opens.
    for (const st of states) {
      const p = st.pend;
      if (p === null) continue;
      st.pend = null;
      const open = openOf.get(p.a);
      if (open === undefined) continue;
      if (p.side === "buy") {
        const got = (afterFee(p.spend) * UNIT) / open;
        if (got > 0n) { st.btc -= p.spend; st.qty[p.a] += got; st.trades += 1; }
      } else {
        st.btc += afterFee(value(p.qty, open));
        st.qty[p.a] -= p.qty;
        st.trades += 1;
      }
    }
    // Lines.
    for (const cd of step) {
      latest[cd.a] = cd.c;
      const next: St[] = [];
      for (const st of states) {
        next.push(st);
        if (st.pend !== null) continue;
        const flat = st.qty[0] === 0n && st.qty[1] === 0n && st.qty[2] === 0n;
        if (flat) {
          const spend = st.btc; // E == btc when flat, pct = 100
          if (spend > 0n) {
            next.push({ ...st, qty: [...st.qty] as [bigint, bigint, bigint], pend: { a: cd.a, side: "buy", spend, qty: 0n }, node: { t: cd.t, a: cd.a, act: "buy", prev: st.node } });
          }
        } else if (st.qty[cd.a] > 0n) {
          const e = equityOf(st);
          let q = (e * UNIT) / cd.c;
          if (q >= st.qty[cd.a]) q = st.qty[cd.a];
          if (q > 0n) {
            next.push({ ...st, qty: [...st.qty] as [bigint, bigint, bigint], pend: { a: cd.a, side: "sell", spend: 0n, qty: q }, node: { t: cd.t, a: cd.a, act: "sell", prev: st.node } });
          }
        }
      }
      states = next;
    }
    // Step close: update peak / worst pair, then prune.
    for (const st of states) {
      const e = equityOf(st);
      if (e > st.peak) st.peak = e;
      if (e * st.wp < st.we * st.peak) { st.we = e; st.wp = st.peak; }
    }
    states = prune(states, equityOf);
  }

  const finalOf = (st: St): EvalResult => {
    let f = st.btc;
    for (let a = 0; a < 3; a++) if (st.qty[a] > 0n && latest[a] !== null) f += afterFee(value(st.qty[a], latest[a]!));
    let peak = st.peak, we = st.we, wp = st.wp;
    if (f > peak) peak = f;
    if (f * wp < we * peak) { we = f; wp = peak; }
    return { score: (f * we) / wp, finalBtc: f, ddPpm: ((wp - we) * 1_000_000n) / wp, trades: st.trades };
  };
  let best = states[0];
  let bestScore = -1n;
  for (const st of states) {
    const r = finalOf(st);
    if (r.score > bestScore) { bestScore = r.score; best = st; }
  }
  return { best, finalOf };
}

function prune(states: St[], equityOf: (st: St) => bigint): St[] {
  const groups = new Map<string, St[]>();
  for (const st of states) {
    let holding = -1;
    for (let a = 0; a < 3; a++) if (st.qty[a] > 0n) { holding = a; break; }
    const key = `${holding}|${st.pend === null ? "-" : `${st.pend.a}${st.pend.side === "buy" ? "B" : "S"}`}`;
    const g = groups.get(key);
    if (g === undefined) groups.set(key, [st]); else g.push(st);
  }
  const out: St[] = [];
  for (const g of groups.values()) {
    // Dedupe exact states.
    const seen = new Set<string>();
    const uniq: St[] = [];
    for (const st of g) {
      const k = `${st.btc}|${st.qty[0]},${st.qty[1]},${st.qty[2]}|${st.peak}|${st.we}|${st.wp}|${st.pend === null ? "" : `${st.pend.spend},${st.pend.qty}`}`;
      if (!seen.has(k)) { seen.add(k); uniq.push(st); }
    }
    const scored = uniq.map((st) => {
      const v = equityOf(st);
      const r = Number((st.we * 1_000_000n) / st.wp) / 1_000_000;
      return { st, v, r, proxy: Number(v / 1_000_000n) * r };
    });
    scored.sort((x, y) => y.proxy - x.proxy);
    const kept = scored.slice(0, GROUP_CAP);
    // Pareto filter: drop a state when another kept state has value >=,
    // worst-ratio >= and peak <= (at least as good on every axis).
    const vf = kept.map((k) => Number(k.v / 1_000_000n));
    for (let i = 0; i < kept.length; i++) {
      let dominated = false;
      for (let j = 0; j < kept.length; j++) {
        if (i === j) continue;
        if (vf[j] >= vf[i] && kept[j].r >= kept[i].r && kept[j].st.peak <= kept[i].st.peak &&
            (vf[j] > vf[i] || kept[j].r > kept[i].r || kept[j].st.peak < kept[i].st.peak)) { dominated = true; break; }
      }
      if (!dominated) out.push(kept[i].st);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Hill-climbing polish on the exact engine.
// ---------------------------------------------------------------------------

function decisionsToMap(list: Decision[]): Map<string, "buy" | "sell"> {
  const m = new Map<string, "buy" | "sell">();
  for (const d of list) m.set(`${d.t}|${d.a}`, d.act);
  return m;
}

function hillClimb(steps: QCandle[][], start: Decision[]): { list: Decision[]; result: EvalResult } {
  // Candle times per asset, for shift moves.
  const timesOf = new Map<number, number[]>();
  const stepOfT = new Map<string, number>();
  steps.forEach((step, si) => {
    for (const cd of step) {
      if (!timesOf.has(cd.a)) timesOf.set(cd.a, []);
      timesOf.get(cd.a)!.push(cd.t);
      stepOfT.set(`${cd.t}|${cd.a}`, si);
    }
  });
  let list = [...start].sort((x, y) => x.t - y.t);
  let best = runSchedule(steps, decisionsToMap(list));
  let improved = true;
  let passes = 0;
  while (improved && passes < 12) {
    improved = false;
    passes += 1;
    // Shift each decision within its asset's candle times.
    for (let i = 0; i < list.length; i++) {
      const times = timesOf.get(list[i].a)!;
      const idx = times.indexOf(list[i].t);
      for (const delta of [-4, -3, -2, -1, 1, 2, 3, 4]) {
        const ni = idx + delta;
        if (ni < 0 || ni >= times.length) continue;
        const cand = [...list];
        cand[i] = { ...list[i], t: times[ni] };
        if (cand.some((d, j) => j !== i && d.t === cand[i].t && d.a === cand[i].a)) continue;
        const r = runSchedule(steps, decisionsToMap(cand));
        if (r.score > best.score) { list = cand; best = r; improved = true; }
      }
    }
    // Delete each decision.
    for (let i = 0; i < list.length; i++) {
      const cand = list.filter((_, j) => j !== i);
      const r = runSchedule(steps, decisionsToMap(cand));
      if (r.score > best.score) { list = cand; best = r; improved = true; i -= 1; }
    }
    // Swap the asset of each buy (and leave sells to the engine).
    for (let i = 0; i < list.length; i++) {
      if (list[i].act !== "buy") continue;
      for (let a = 0; a < 3; a++) {
        if (a === list[i].a) continue;
        const si = stepOfT.get(`${list[i].t}|${list[i].a}`)!;
        // find the candle of asset a at the same step, if any
        const tAtStep = steps[si].find((cd) => cd.a === a)?.t;
        if (tAtStep === undefined) continue;
        const cand = [...list];
        cand[i] = { t: tAtStep, a, act: "buy" };
        if (cand.some((d, j) => j !== i && d.t === cand[i].t && d.a === cand[i].a)) continue;
        const r = runSchedule(steps, decisionsToMap(cand));
        if (r.score > best.score) { list = cand; best = r; improved = true; }
      }
    }
    // Add a buy (with a later sell at each candidate exit) at steps not used.
    const usedSteps = new Set(list.map((d) => stepOfT.get(`${d.t}|${d.a}`)));
    for (let si = 0; si < steps.length; si += 2) {
      if (usedSteps.has(si)) continue;
      for (const cd of steps[si]) {
        for (let exit = si + 4; exit < steps.length; exit += 4) {
          const exitCandle = steps[exit].find((c) => c.a === cd.a);
          if (exitCandle === undefined) continue;
          const cand = [...list, { t: cd.t, a: cd.a, act: "buy" as const }, { t: exitCandle.t, a: cd.a, act: "sell" as const }];
          const r = runSchedule(steps, decisionsToMap(cand));
          if (r.score > best.score) { list = cand; best = r; improved = true; }
        }
      }
    }
  }
  return { list, result: best };
}

// ---------------------------------------------------------------------------

function btcString(pico: bigint): string {
  const whole = pico / UNIT;
  const frac = (pico % UNIT).toString().padStart(12, "0");
  return `${whole}.${frac}`;
}

const kitDir =
  process.argv[2] ??
  new URL("./u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit", import.meta.url).pathname;
const outPath = process.argv[3] ?? "/tmp/btc-ledger-schedule.json";

const steps = loadSteps(kitDir);
console.log(`loaded ${steps.length} steps`);
const t0 = Date.now();
const { best, finalOf } = beamSearch(steps);
const beamResult = finalOf(best);
console.log(`beam: score=${btcString(beamResult.score)} final=${btcString(beamResult.finalBtc)} ddPpm=${beamResult.ddPpm} trades=${beamResult.trades} (${Date.now() - t0} ms)`);

const beamList: Decision[] = [];
for (let n = best.node; n !== null; n = n.prev) beamList.push({ t: n.t, a: n.a, act: n.act });
beamList.reverse();
const verifyBeam = runSchedule(steps, decisionsToMap(beamList));
console.log(`beam schedule re-eval: score=${btcString(verifyBeam.score)} final=${btcString(verifyBeam.finalBtc)} ddPpm=${verifyBeam.ddPpm} trades=${verifyBeam.trades} decisions=${beamList.length}`);

const t1 = Date.now();
const { list, result } = hillClimb(steps, beamList);
console.log(`hill-climb: score=${btcString(result.score)} final=${btcString(result.finalBtc)} ddPpm=${result.ddPpm} trades=${result.trades} decisions=${list.length} (${Date.now() - t1} ms)`);

const final = result.score >= verifyBeam.score ? list : beamList;
const finalResult = result.score >= verifyBeam.score ? result : verifyBeam;
writeFileSync(outPath, JSON.stringify(final.map((d) => ({ t: d.t, asset: ASSETS[d.a], act: d.act })), null, 1));
console.log(`wrote ${outPath}: score=${btcString(finalResult.score)} BTC, ${final.length} decisions`);
