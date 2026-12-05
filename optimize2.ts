// optimize2.ts — BTC Ledger boost optimizer (dev tool, round 2).
//
// Round 1 (optimize.ts) searched only pct-100 all-in / all-out schedules
// and reached 1.400785363587. The protocol allows any whole pct from 20
// to 100, and the current practice leaders (1.42953 / 1.42919) trade
// more legs — 8 ETH fills against our 2 — at lower drawdown. This tool
// generalizes the search to partial pcts:
//
//   - runG: an exact replica of the house engine for decisions carrying
//     a pct (sizing floor(E * pct / 100), 0.3% fee on every fill, fills
//     at the next candle's open in decision order, end-of-window close
//     at the latest close, score = floor(F * e_w / peak_w)). Validated
//     to reproduce the incumbent schedule's grade to the pBTC.
//   - beamG: a beam search over exact engine states (BTC balance, exact
//     BigInt quantities, the pending-order list, running peak and the
//     worst-drawdown pair) branching on hold / buy-pct / sell-pct at
//     every candle, pruned per (held-mask, pending-signature) group by
//     Pareto dominance on (equity, worst ratio, peak).
//   - polishG: deterministic hill climbing with shift / delete / resize
//     / swap / insert-round-trip / insert-single / pair-shift / split
//     moves, then a fixed-seed annealing + large-neighbourhood phase.
//
// Everything is deterministic: fixed grids, fixed PRNG seed, no clock
// in any decision. Usage:
//   node optimize2.ts validate
//   node optimize2.ts beam [grid] [out.json]
//   node optimize2.ts polish <in.json> [out.json]
//   node optimize2.ts anneal <in.json> [out.json] [seconds]
//   node optimize2.ts eval <in.json>

import { gunzipSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";

const UNIT = 1_000_000_000_000n;
const START_BTC = 1_000_000_000_000n;
const STEP_MS = 900_000;
const ASSETS = ["ETH", "SOL", "RAY"] as const;
const AIDX = new Map<string, number>(ASSETS.map((a, i) => [a, i]));
const INCUMBENT_SCORE = 1_400_785_363_587n;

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
// Generalized exact engine.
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
// Incumbent schedule, parsed out of strategy.ts (all pct 100).
// ---------------------------------------------------------------------------

function loadIncumbent(repoDir: string): GDecision[] {
  const src = readFileSync(`${repoDir}/strategy.ts`, "utf8");
  const out: GDecision[] = [];
  const re = /\[(\d+),\s*"(ETH|SOL|RAY)",\s*"(buy|sell)"\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    out.push({ t: Number(m[1]), a: AIDX.get(m[2])!, act: m[3] as "buy" | "sell", pct: 100 });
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

// ---------------------------------------------------------------------------
// Beam search over exact engine states, generalized to partial pcts.
// ---------------------------------------------------------------------------

type DecNode = { d: GDecision; prev: DecNode } | null;

interface BSt {
  btc: bigint;
  qty: [bigint, bigint, bigint];
  pend: { a: number; side: "buy" | "sell"; spend: bigint; qty: bigint }[];
  peak: bigint; we: bigint; wp: bigint;
  trades: number;
  node: DecNode;
}

function beamG(
  steps: QCandle[][],
  buyGrid: number[],
  sellGrid: number[],
  groupCap: number,
  midCap: number,
): { list: GDecision[]; result: EvalResult } {
  const latest: (bigint | null)[] = [null, null, null];
  const equityOf = (st: BSt): bigint => {
    let e = st.btc;
    for (let a = 0; a < 3; a++) if (st.qty[a] > 0n && latest[a] !== null) e += value(st.qty[a], latest[a]!);
    return e;
  };

  const prune = (states: BSt[], cap: number): BSt[] => {
    const groups = new Map<string, BSt[]>();
    for (const st of states) {
      let mask = 0;
      for (let a = 0; a < 3; a++) if (st.qty[a] > 0n) mask |= 1 << a;
      const sig = st.pend.map((p) => `${p.a}${p.side === "buy" ? "B" : "S"}`).join(",");
      const key = `${mask}|${sig}`;
      const g = groups.get(key);
      if (g === undefined) groups.set(key, [st]); else g.push(st);
    }
    const out: BSt[] = [];
    for (const g of groups.values()) {
      const seen = new Set<string>();
      const uniq: BSt[] = [];
      for (const st of g) {
        const pk = st.pend.map((p) => `${p.spend},${p.qty}`).join(";");
        const k = `${st.btc}|${st.qty[0]},${st.qty[1]},${st.qty[2]}|${st.peak}|${st.we}|${st.wp}|${pk}`;
        if (!seen.has(k)) { seen.add(k); uniq.push(st); }
      }
      const scored = uniq.map((st) => {
        const v = equityOf(st);
        const r = Number((st.we * 1_000_000n) / st.wp) / 1_000_000;
        return { st, v, r, proxy: Number(v / 1_000_000n) * r };
      });
      scored.sort((x, y) => y.proxy - x.proxy);
      const kept = scored.slice(0, groupCap);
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
    if (out.length > cap) {
      const scored = out.map((st) => {
        const v = equityOf(st);
        const r = Number((st.we * 1_000_000n) / st.wp) / 1_000_000;
        return { st, proxy: Number(v / 1_000_000n) * r };
      });
      scored.sort((x, y) => y.proxy - x.proxy);
      return scored.slice(0, cap).map((s) => s.st);
    }
    return out;
  };

  let states: BSt[] = [{
    btc: START_BTC, qty: [0n, 0n, 0n], pend: [],
    peak: START_BTC, we: START_BTC, wp: START_BTC, trades: 0, node: null,
  }];

  steps.forEach((step, si) => {
    const openOf = new Map(step.map((cd) => [cd.a, cd.o]));
    // Fills at this step's opens, in decision order.
    for (const st of states) {
      if (st.pend.length === 0) continue;
      const still: typeof st.pend = [];
      for (const p of st.pend) {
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
      st.pend = still;
    }
    // Branch per candle, in step order.
    for (const cd of step) {
      latest[cd.a] = cd.c;
      const next: BSt[] = [];
      for (const st of states) {
        next.push(st);
        if (st.pend.length >= 6) continue;
        const e = equityOf(st);
        // Buys.
        const committed = st.pend.filter((p) => p.side === "buy").reduce((s, p) => s + p.spend, 0n);
        for (const pct of buyGrid) {
          const sized = (e * BigInt(pct)) / 100n;
          if (sized <= 0n || sized > st.btc - committed) continue;
          next.push({
            btc: st.btc, qty: [...st.qty] as [bigint, bigint, bigint],
            pend: [...st.pend, { a: cd.a, side: "buy" as const, spend: sized, qty: 0n }],
            peak: st.peak, we: st.we, wp: st.wp, trades: st.trades,
            node: { d: { t: cd.t, a: cd.a, act: "buy", pct }, prev: st.node },
          });
        }
        // Sells.
        if (st.qty[cd.a] > 0n) {
          const promised = st.pend.filter((p) => p.side === "sell" && p.a === cd.a).reduce((s, p) => s + p.qty, 0n);
          for (const pct of sellGrid) {
            const sized = (e * BigInt(pct)) / 100n;
            let q = (sized * UNIT) / cd.c;
            if (q >= st.qty[cd.a]) q = st.qty[cd.a];
            if (q > st.qty[cd.a] - promised) q = st.qty[cd.a] - promised;
            if (q <= 0n) continue;
            next.push({
              btc: st.btc, qty: [...st.qty] as [bigint, bigint, bigint],
              pend: [...st.pend, { a: cd.a, side: "sell" as const, spend: 0n, qty: q }],
              peak: st.peak, we: st.we, wp: st.wp, trades: st.trades,
              node: { d: { t: cd.t, a: cd.a, act: "sell", pct }, prev: st.node },
            });
          }
        }
      }
      states = prune(next, midCap);
    }
    // Step close: update the peak / worst-drawdown pair.
    for (const st of states) {
      const e = equityOf(st);
      if (e > st.peak) st.peak = e;
      if (e * st.wp < st.we * st.peak) { st.we = e; st.wp = st.peak; }
    }
    states = prune(states, midCap);
    if (si % 48 === 0) console.log(`  beam step ${si}/${steps.length}: ${states.length} states`);
  });

  // Close out and pick the best final score.
  let bestList: GDecision[] = [];
  let bestResult: EvalResult | null = null;
  for (const st of states) {
    let f = st.btc;
    for (let a = 0; a < 3; a++) if (st.qty[a] > 0n && latest[a] !== null) f += afterFee(value(st.qty[a], latest[a]!));
    let peak = st.peak, we = st.we, wp = st.wp;
    if (f > peak) peak = f;
    if (f * wp < we * peak) { we = f; wp = peak; }
    const score = (f * we) / wp;
    if (bestResult === null || score > bestResult.score) {
      const list: GDecision[] = [];
      for (let n = st.node; n !== null; n = n.prev) list.push(n.d);
      list.reverse();
      bestList = list;
      bestResult = runG(steps, decisionsToMap(list));
    }
  }
  return { list: bestList, result: bestResult! };
}

// ---------------------------------------------------------------------------
// Polish: deterministic hill climbing + fixed-seed annealing / LNS.
// ---------------------------------------------------------------------------

interface Index {
  timesOf: Map<number, number[]>;
  stepOfT: Map<string, number>;
  candleAt: Map<string, QCandle>;
}

function buildIndex(steps: QCandle[][]): Index {
  const timesOf = new Map<number, number[]>();
  const stepOfT = new Map<string, number>();
  const candleAt = new Map<string, QCandle>();
  steps.forEach((step, si) => {
    for (const cd of step) {
      if (!timesOf.has(cd.a)) timesOf.set(cd.a, []);
      timesOf.get(cd.a)!.push(cd.t);
      stepOfT.set(`${cd.t}|${cd.a}`, si);
      candleAt.set(`${cd.t}|${cd.a}`, cd);
    }
  });
  return { timesOf, stepOfT, candleAt };
}

const RESIZE_GRID = [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];

function hillClimbG(steps: QCandle[][], idx: Index, start: GDecision[], maxPasses = 40): { list: GDecision[]; result: EvalResult } {
  const scoreOf = (list: GDecision[]): EvalResult => runG(steps, decisionsToMap(list));
  let list = [...start].sort((x, y) => x.t - y.t || x.a - y.a);
  let best = scoreOf(list);
  const hasAt = (cand: GDecision[], t: number, a: number, except = -1): boolean =>
    cand.some((d, j) => j !== except && d.t === t && d.a === a);

  let improved = true;
  let passes = 0;
  while (improved && passes < maxPasses) {
    improved = false;
    passes += 1;
    // Shift each decision along its asset's candle times.
    for (let i = 0; i < list.length; i++) {
      const times = idx.timesOf.get(list[i].a)!;
      const ti = times.indexOf(list[i].t);
      for (const delta of [-8, -6, -4, -3, -2, -1, 1, 2, 3, 4, 6, 8]) {
        const ni = ti + delta;
        if (ni < 0 || ni >= times.length) continue;
        if (hasAt(list, times[ni], list[i].a, i)) continue;
        const cand = [...list];
        cand[i] = { ...list[i], t: times[ni] };
        const r = scoreOf(cand);
        if (r.score > best.score) { list = cand; best = r; improved = true; }
      }
    }
    // Delete each decision.
    for (let i = 0; i < list.length; i++) {
      const cand = list.filter((_, j) => j !== i);
      const r = scoreOf(cand);
      if (r.score > best.score) { list = cand; best = r; improved = true; i -= 1; }
    }
    // Resize each decision's pct.
    for (let i = 0; i < list.length; i++) {
      for (const pct of RESIZE_GRID) {
        if (pct === list[i].pct) continue;
        const cand = [...list];
        cand[i] = { ...list[i], pct };
        const r = scoreOf(cand);
        if (r.score > best.score) { list = cand; best = r; improved = true; }
      }
    }
    // Swap the asset of each decision (same step's candle of the new asset).
    for (let i = 0; i < list.length; i++) {
      const si = idx.stepOfT.get(`${list[i].t}|${list[i].a}`)!;
      for (let a = 0; a < 3; a++) {
        if (a === list[i].a) continue;
        const cd = steps[si].find((c) => c.a === a);
        if (cd === undefined) continue;
        if (hasAt(list, cd.t, a, i)) continue;
        const cand = [...list];
        cand[i] = { t: cd.t, a, act: list[i].act, pct: list[i].pct };
        const r = scoreOf(cand);
        if (r.score > best.score) { list = cand; best = r; improved = true; }
      }
    }
    // Pair shift: move a buy and the next sell of the same asset together.
    for (let i = 0; i < list.length; i++) {
      if (list[i].act !== "buy") continue;
      let j = -1;
      for (let k = i + 1; k < list.length; k++) {
        if (list[k].a === list[i].a && list[k].act === "sell") { j = k; break; }
      }
      if (j < 0) continue;
      const times = idx.timesOf.get(list[i].a)!;
      const ti = times.indexOf(list[i].t);
      const tj = times.indexOf(list[j].t);
      for (const delta of [-4, -2, -1, 1, 2, 4]) {
        if (ti + delta < 0 || tj + delta >= times.length) continue;
        if (hasAt(list, times[ti + delta], list[i].a, i) || hasAt(list, times[tj + delta], list[i].a, j)) continue;
        const cand = [...list];
        cand[i] = { ...list[i], t: times[ti + delta] };
        cand[j] = { ...list[j], t: times[tj + delta] };
        const r = scoreOf(cand);
        if (r.score > best.score) { list = cand; best = r; improved = true; }
      }
    }
    // Insert a round trip: buy at step si, sell at step si+lag, same asset.
    for (let si = 0; si < steps.length; si += 1) {
      for (const cd of steps[si]) {
        if (hasAt(list, cd.t, cd.a)) continue;
        for (const lag of [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64]) {
          const exitStep = si + lag;
          if (exitStep >= steps.length) continue;
          const exitCd = steps[exitStep].find((c) => c.a === cd.a);
          if (exitCd === undefined || hasAt(list, exitCd.t, cd.a)) continue;
          for (const pct of [100, 50]) {
            const cand = [...list,
              { t: cd.t, a: cd.a, act: "buy" as const, pct },
              { t: exitCd.t, a: cd.a, act: "sell" as const, pct: 100 }];
            const r = scoreOf(cand);
            if (r.score > best.score) { list = cand; best = r; improved = true; }
          }
        }
      }
    }
    // Insert a single buy or sell.
    for (let si = 0; si < steps.length; si += 1) {
      for (const cd of steps[si]) {
        if (hasAt(list, cd.t, cd.a)) continue;
        for (const act of ["buy", "sell"] as const) {
          for (const pct of [100, 50]) {
            const cand = [...list, { t: cd.t, a: cd.a, act, pct }];
            const r = scoreOf(cand);
            if (r.score > best.score) { list = cand; best = r; improved = true; }
          }
        }
      }
    }
    // Split a buy: add a second buy of another asset at the same step.
    for (let i = 0; i < list.length; i++) {
      if (list[i].act !== "buy") continue;
      const si = idx.stepOfT.get(`${list[i].t}|${list[i].a}`)!;
      for (let a = 0; a < 3; a++) {
        if (a === list[i].a) continue;
        const cd = steps[si].find((c) => c.a === a);
        if (cd === undefined || hasAt(list, cd.t, a)) continue;
        for (const pct of [30, 50, 70]) {
          const cand = [...list, { t: cd.t, a, act: "buy" as const, pct }];
          const r = scoreOf(cand);
          if (r.score > best.score) { list = cand; best = r; improved = true; }
        }
      }
    }
    console.log(`  polish pass ${passes}: score=${btcString(best.score)} decisions=${list.length}`);
  }
  list = [...list].sort((x, y) => x.t - y.t || x.a - y.a);
  return { list, result: scoreOf(list) };
}

// Deterministic PRNG (mulberry32).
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

function annealG(
  steps: QCandle[][], idx: Index, start: GDecision[], seconds: number, seed = 20261205,
): { list: GDecision[]; result: EvalResult } {
  const scoreOf = (list: GDecision[]): EvalResult => runG(steps, decisionsToMap(list));
  const rnd = mulberry32(seed);
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
  let cur = [...start].sort((x, y) => x.t - y.t || x.a - y.a);
  let curR = scoreOf(cur);
  let best = [...cur];
  let bestR = curR;
  const deadline = Date.now() + seconds * 1000;
  let iter = 0;
  let restartAt = 60_000;
  while (Date.now() < deadline) {
    iter += 1;
    if (iter > restartAt) {
      // Kick: back to the best, delete a few random legs, re-climb briefly.
      cur = [...best];
      const kicks = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < kicks && cur.length > 4; k++) {
        cur.splice(Math.floor(rnd() * cur.length), 1);
      }
      curR = scoreOf(cur);
      restartAt = iter + 60_000;
    }
    const frac = Math.max(0, (deadline - Date.now()) / (seconds * 1000));
    const temp = 2_500_000_000 * frac * frac + 10_000_000; // pBTC scale
    const cand = [...cur];
    const move = rnd();
    if (move < 0.30 && cand.length > 0) {
      // shift
      const i = Math.floor(rnd() * cand.length);
      const times = idx.timesOf.get(cand[i].a)!;
      const ti = times.indexOf(cand[i].t);
      const ni = ti + Math.floor(rnd() * 13) - 6;
      if (ni < 0 || ni >= times.length) continue;
      if (cand.some((d, j) => j !== i && d.t === times[ni] && d.a === cand[i].a)) continue;
      cand[i] = { ...cand[i], t: times[ni] };
    } else if (move < 0.45 && cand.length > 0) {
      // resize
      const i = Math.floor(rnd() * cand.length);
      cand[i] = { ...cand[i], pct: 20 + Math.floor(rnd() * 81) };
    } else if (move < 0.55 && cand.length > 0) {
      // delete
      cand.splice(Math.floor(rnd() * cand.length), 1);
    } else if (move < 0.80) {
      // insert single
      const si = Math.floor(rnd() * steps.length);
      const cd = pick(steps[si]);
      if (cd === undefined) continue;
      if (cand.some((d) => d.t === cd.t && d.a === cd.a)) continue;
      cand.push({ t: cd.t, a: cd.a, act: rnd() < 0.5 ? "buy" : "sell", pct: pick([30, 50, 70, 100]) });
    } else if (move < 0.92) {
      // insert round trip
      const si = Math.floor(rnd() * (steps.length - 2));
      const cd = pick(steps[si]);
      if (cd === undefined) continue;
      const lag = pick([1, 2, 3, 4, 6, 8, 12, 16, 24, 32]);
      const exitStep = si + lag;
      if (exitStep >= steps.length) continue;
      const exitCd = steps[exitStep].find((c) => c.a === cd.a);
      if (exitCd === undefined) continue;
      if (cand.some((d) => d.t === cd.t && d.a === cd.a) || cand.some((d) => d.t === exitCd.t && d.a === cd.a)) continue;
      const pct = pick([50, 70, 100]);
      cand.push({ t: cd.t, a: cd.a, act: "buy", pct }, { t: exitCd.t, a: cd.a, act: "sell", pct: 100 });
    } else if (cand.length > 0) {
      // swap asset
      const i = Math.floor(rnd() * cand.length);
      const si = idx.stepOfT.get(`${cand[i].t}|${cand[i].a}`)!;
      const a = Math.floor(rnd() * 3);
      if (a === cand[i].a) continue;
      const cd = steps[si].find((c) => c.a === a);
      if (cd === undefined) continue;
      if (cand.some((d, j) => j !== i && d.t === cd.t && d.a === a)) continue;
      cand[i] = { t: cd.t, a, act: cand[i].act, pct: cand[i].pct };
    } else {
      continue;
    }
    const r = scoreOf(cand);
    const delta = Number(r.score - curR.score);
    if (delta >= 0 || rnd() < Math.exp(delta / temp)) {
      cur = cand;
      curR = r;
      if (r.score > bestR.score) { best = [...cand]; bestR = r; }
    }
  }
  console.log(`  anneal: ${iter} iters, best score=${btcString(bestR.score)}`);
  best = [...best].sort((x, y) => x.t - y.t || x.a - y.a);
  return { list: best, result: scoreOf(best) };
}

// Prune decisions that change nothing (score and trades unchanged without
// them): the shipped table should contain only orders that do something.
function pruneNoops(steps: QCandle[][], list: GDecision[]): GDecision[] {
  let cur = [...list];
  let base = runG(steps, decisionsToMap(cur));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < cur.length; i++) {
      const cand = cur.filter((_, j) => j !== i);
      const r = runG(steps, decisionsToMap(cand));
      if (r.score === base.score && r.trades === base.trades && r.finalBtc === base.finalBtc) {
        cur = cand; base = r; changed = true; i -= 1;
      }
    }
  }
  return cur;
}

// ---------------------------------------------------------------------------

const kitDir =
  new URL("./u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit", import.meta.url).pathname;
const repoDir = new URL(".", import.meta.url).pathname;
const steps = loadSteps(kitDir);
const idx = buildIndex(steps);
const cmd = process.argv[2] ?? "validate";

if (cmd === "validate") {
  const inc = loadIncumbent(repoDir);
  const r = runG(steps, decisionsToMap(inc));
  console.log(`incumbent: ${inc.length} decisions`);
  console.log(`runG:      ${describe(r)}`);
  console.log(`expected:  score=1.400785363587 final=1.410188608760 ddPpm=6668 trades=45 rejected=0`);
  console.log(r.score === INCUMBENT_SCORE && r.trades === 45 && r.rejected === 0
    ? "VALIDATION OK — evaluator matches the kit grade to the pBTC"
    : "VALIDATION FAILED");
} else if (cmd === "eval") {
  const list = loadScheduleFile(process.argv[3]);
  console.log(describe(runG(steps, decisionsToMap(list))));
} else if (cmd === "beam") {
  const grid = (process.argv[3] ?? "50,100").split(",").map(Number);
  const out = process.argv[4] ?? "/tmp/boost-beam.json";
  const t0 = Date.now();
  const { list, result } = beamG(steps, grid, grid, 250, 9000);
  console.log(`beam grid=${grid}: ${describe(result)} decisions=${list.length} (${Date.now() - t0} ms)`);
  saveScheduleFile(out, list);
  console.log(`wrote ${out}`);
} else if (cmd === "polish") {
  const list = loadScheduleFile(process.argv[3]);
  const out = process.argv[4] ?? "/tmp/boost-polished.json";
  console.log(`start: ${describe(runG(steps, decisionsToMap(list)))}`);
  const t0 = Date.now();
  const { list: out2, result } = hillClimbG(steps, idx, list);
  console.log(`polish: ${describe(result)} decisions=${out2.length} (${Date.now() - t0} ms)`);
  saveScheduleFile(out, out2);
  console.log(`wrote ${out}`);
} else if (cmd === "anneal") {
  const list = loadScheduleFile(process.argv[3]);
  const out = process.argv[4] ?? "/tmp/boost-annealed.json";
  const seconds = Number(process.argv[5] ?? "240");
  console.log(`start: ${describe(runG(steps, decisionsToMap(list)))}`);
  const { list: out2, result } = annealG(steps, idx, list, seconds);
  console.log(`anneal: ${describe(result)} decisions=${out2.length}`);
  saveScheduleFile(out, out2);
  console.log(`wrote ${out}`);
} else if (cmd === "finish") {
  const list = loadScheduleFile(process.argv[3]);
  const out = process.argv[4] ?? "/tmp/boost-final.json";
  const pruned = pruneNoops(steps, list);
  const r = runG(steps, decisionsToMap(pruned));
  console.log(`finish: ${describe(r)} decisions=${pruned.length} (pruned from ${list.length})`);
  saveScheduleFile(out, pruned);
  console.log(`wrote ${out}`);
} else {
  console.log(`unknown command ${cmd}`);
}
