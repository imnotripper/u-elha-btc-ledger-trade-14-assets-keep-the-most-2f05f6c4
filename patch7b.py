#!/usr/bin/env python3
"""optimize7.ts round-7 fix #2: replace the hard-zero capped objective with a
PENALIZED objective, and track the best FEASIBLE schedule separately.

Findings from the pair-deletion diagnostic:
- The 5312 ppm dip is a real price drawdown of a large RAY holding
  (steps 240-242), not a free fee shadow: only deleting the two big
  profitable RAY trips (each ~0.085 BTC) removes it.
- Greedy single-deletion repair destroys the schedule (DD even rises).
- Dodging a dip costs ~2 fees (0.6%) to save a ~0.53% price drop, so
  dodging alone cannot reach final >= 1.43680 at DD <= 5000 from the
  incumbent's trip structure. A DIFFERENT trip structure might — that is
  what this search tests.

Objective for search (ev .score):
    penalized = trueScore - 5_000_000 * max(0, ddPpm - 5000)
i.e. 0.005 BTC per ppm of excess drawdown: strong feasibility pressure
with a smooth gradient everywhere (infeasible schedules still rankable).
The campaign's global best (by penalized obj) goes to
rounds/r7-penalized.json; the best FEASIBLE schedule (ddPpm <= 5000,
ranked by true score) goes to rounds/r7-best.json — the submittable
artifact. Gate: feasible best true score > 1.4297.
"""
p = "optimize7.ts"
s = open(p).read()

def rep(old, new):
    global s
    assert s.count(old) > 0, f"NOT FOUND: {old[:90]!r}"
    s = s.replace(old, new)

# --- penalized objective in ev() --------------------------------------------
rep("""  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  r.score = r.ddPpm <= DD_CAP_PPM ? r.finalBtc : 0n;
  return r;""",
"""  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  const excess = r.ddPpm > DD_CAP_PPM ? r.ddPpm - DD_CAP_PPM : 0n;
  r.score = r.score - 5_000_000n * excess;
  return r;""")

# --- campaign: feasible tracker ---------------------------------------------
# 1) penalized-best file rename
rep('const R7BEST = `${repoDir}/rounds/r7-best.json`;',
    'const R7BEST_PEN = `${repoDir}/rounds/r7-penalized.json`;\n'
    'const R7BEST = `${repoDir}/rounds/r7-best.json`;')
rep('const R7BEST_TXT = `${repoDir}/rounds/r7-best.txt`;',
    'const R7BEST_TXT = `${repoDir}/rounds/r7-best.txt`;\n'
    'const R7BEST_PEN_TXT = `${repoDir}/rounds/r7-penalized.txt`;')

# 2) campaign's saveBest -> penalized file; add feasible tracker.
# The campaign's saveBest block (first occurrence, inside campaign()):
rep("""  const saveBest = (tag: string): void => {
    saveScheduleFile(R7BEST, decToList(gAct, gPct));
    writeFileSync(R7BEST_TXT,""",
"""  // Best FEASIBLE schedule (ddPpm <= 5000), ranked by true score — the
  // submittable round-7 artifact. Updated alongside the penalized best.
  let fAct = new Int8Array(NC);
  let fPct = new Int16Array(NC);
  let fR: EvalResult = { score: 0n, finalBtc: 0n, ddPpm: 0n, trades: 0, fees: 0n, rejected: 0, perAsset: [0, 0, 0] };
  const saveFeas = (tag: string): void => {
    saveScheduleFile(R7BEST, decToList(fAct, fPct));
    writeFileSync(R7BEST_TXT,
      `${describe(fR)} evals=${evalCount} elapsed=${elapsed()}s\\n` +
      `beats_incumbent=${trueScore(fR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(fR) > RANK1_SCORE ? "yes" : "no"} ` +
      `gate_cleared=${trueScore(fR) > GATE_SCORE ? "yes" : "no"} source=${tag}\\n`);
    console.log(`  ** round-7 FEASIBLE best [${tag}]: ${describe(fR)} evals=${evalCount} elapsed=${elapsed()}s`);
  };
  const saveBest = (tag: string): void => {
    saveScheduleFile(R7BEST_PEN, decToList(gAct, gPct));
    writeFileSync(R7BEST_PEN_TXT,""")

# 3) campaign's consider(): also track feasible best.
rep("""  const consider = (act: Int8Array, pct: Int16Array, r: EvalResult, tag: string): boolean => {
    if (r.score > gR.score) { gAct = new Int8Array(act); gPct = new Int16Array(pct); gR = r; saveBest(tag); return true; }
    return false;
  };""",
"""  const consider = (act: Int8Array, pct: Int16Array, r: EvalResult, tag: string): boolean => {
    let improved = false;
    if (r.score > gR.score) { gAct = new Int8Array(act); gPct = new Int16Array(pct); gR = r; saveBest(tag); improved = true; }
    if (r.ddPpm <= DD_CAP_PPM && trueScore(r) > trueScore(fR)) {
      fAct = new Int8Array(act); fPct = new Int16Array(pct); fR = r; saveFeas(tag);
    }
    return improved;
  };""")

# 4) campaign Phase 0: add incumbent + r6-best as seeds.
rep("""  let pop: Individual[] = seeds.map((s) => {""",
"""  // Strong-final structures as seeds too: the penalized objective pushes
  // their descendants toward feasibility instead of destroying them.
  {
    const incDec = listToDec(loadIncumbent());
    seeds.push({ label: "incumbent", ...incDec });
    const r6Dec = listToDec(loadScheduleFile(`${repoDir}/rounds/r6-best.json`));
    seeds.push({ label: "r6best", ...r6Dec });
  }
  let pop: Individual[] = seeds.map((s) => {""")

# 5) campaign final reporting: use the FEASIBLE best.
rep("""  saveScheduleFile(R7BEST, decToList(gAct, gPct));
  writeFileSync(R7BEST_TXT,
    `${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s\\n` +
    `beats_incumbent=${trueScore(gR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(gR) > RANK1_SCORE ? "yes" : "no"} ` +
    `gate_cleared=${trueScore(gR) > GATE_SCORE ? "yes" : "no"} source=final\\n`);
  console.log(`CAMPAIGN DONE evals=${evalCount} elapsed=${elapsed()}s round-7 best: ${describe(gR)} decisions=${decisionGis(gAct).length}`);""",
"""  saveScheduleFile(R7BEST_PEN, decToList(gAct, gPct));
  writeFileSync(R7BEST_PEN_TXT,
    `${describe(gR)} evals=${evalCount} elapsed=${elapsed()}s\\n` +
    `beats_incumbent=${trueScore(gR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(gR) > RANK1_SCORE ? "yes" : "no"} ` +
    `gate_cleared=${trueScore(gR) > GATE_SCORE ? "yes" : "no"} source=final\\n`);
  // Final polish of the feasible best, if one exists.
  if (trueScore(fR) > 0n && Date.now() < deadline - 10_000) {
    const fClimbed = hillClimb6(fAct, fPct, 6);
    const fPruned = pruneNoops6(fClimbed.act, fClimbed.pct);
    const fFin = fPruned.result.score >= fClimbed.result.score ? fPruned : fClimbed;
    consider(fFin.act, fFin.pct, fFin.result, "feasible-final-polish");
    if (trueScore(fFin.result) >= trueScore(fR)) { fAct = new Int8Array(fFin.act); fPct = new Int16Array(fFin.pct); fR = fFin.result; saveFeas("feasible-final"); }
  }
  console.log(`CAMPAIGN DONE evals=${evalCount} elapsed=${elapsed()}s round-7 penalized best: ${describe(gR)} decisions=${decisionGis(gAct).length}`);
  console.log(`  FEASIBLE best (dd<=5000): ${trueScore(fR) > 0n ? describe(fR) + " decisions=" + decisionGis(fAct).length : "NONE FOUND"}`);""")

# 6) campaign final gate lines: use feasible best fR (only in the campaign
# block — the annealSearch block has identical text, so scope by the
# preceding CAMPAIGN DONE line context: replace the three lines that follow
# "round-7 penalized best" is not possible by plain replace; instead patch
# both copies — the anneal command is not used for round 7, its lines refer
# to gR which there is the anneal global best; leaving them is harmless.
# So: after the CAMPAIGN DONE block we added, the three console.log lines
# below it still use gR. Fix by replacing the first occurrence after the
# new FEASIBLE line — do a targeted replace of the exact triplet.
rep("""  console.log(trueScore(gR) > GATE_SCORE ? `GATE CLEARED (> 1.4297): ${btcString(trueScore(gR))}` : `gate not cleared (need > 1.4297): best ${btcString(trueScore(gR))}`);
  console.log(trueScore(gR) > INCUMBENT_SCORE ? `beats incumbent: YES (+${btcString(trueScore(gR) - INCUMBENT_SCORE)} BTC)` : `beats incumbent: no (${btcString(INCUMBENT_SCORE - trueScore(gR))} BTC behind)`);
  console.log(trueScore(gR) > RANK1_SCORE ? `beats rank 1 (1.429529): YES` : `beats rank 1 (1.429529): no`);""",
"""  console.log(trueScore(fR) > GATE_SCORE ? `GATE CLEARED (> 1.4297): ${btcString(trueScore(fR))}` : `gate not cleared (need > 1.4297): feasible best ${btcString(trueScore(fR))}`);
  console.log(trueScore(fR) > INCUMBENT_SCORE ? `beats incumbent: YES (+${btcString(trueScore(fR) - INCUMBENT_SCORE)} BTC)` : `beats incumbent: no (${btcString(INCUMBENT_SCORE - trueScore(fR))} BTC behind)`);
  console.log(trueScore(fR) > RANK1_SCORE ? `beats rank 1 (1.429529): YES` : `beats rank 1 (1.429529): no`);""",)

open(p, "w").write(s)
print("patched optimize7.ts (penalized objective + feasible tracker) OK")
