#!/usr/bin/env python3
"""Turn optimize7.ts (penalized DD-cap objective) into optimize8.ts
(round 8: FINAL-MAXIMIZATION test with multi-position emphasis).

Question under test (Bro approved 2026-12-05 17:17 WIB): can ANY schedule
beat the full-switch foresight bound final = 1.437272? The bound's DP only
expresses single-position full switches; concurrent multi-asset positions
are the one structure it cannot represent. Rounds 5-7 searched score with
partial positions mixed in; this round searches FINAL ONLY, so
multi-position structures get full selection pressure.

- ev().score = finalBtc (search objective). trueScore still stashed.
- The old "feasible" tracker becomes a SCORE tracker: best by trueScore
  (any DD) -> rounds/r8-best.json (the submittable candidate).
- Best by final -> rounds/r8-finalmax.json.
- Extra seeds: r7-penalized (DD 5195 structure) + pack-overlap-d
  (slack 400, up to 52 trips — the most concurrent seed yet).
"""
p = "optimize8.ts"
s = open(p).read()

def rep(old, new):
    global s
    assert s.count(old) > 0, f"NOT FOUND: {old[:90]!r}"
    s = s.replace(old, new)

# --- renames (longest first so prefixes don't corrupt) ----------------------
s = s.replace("optimize7.ts", "optimize8.ts")
s = s.replace("R7BEST_PEN_TXT", "R8FINAL_TXT")
s = s.replace("R7BEST_PEN", "R8FINAL")
s = s.replace("R7BEST_TXT", "R8BEST_TXT")
s = s.replace("R7BEST", "R8BEST")
s = s.replace("r7-penalized.json", "r8-finalmax.json")
s = s.replace("r7-penalized.txt", "r8-finalmax.txt")
s = s.replace("r7-best.json", "r8-best.json")
s = s.replace("r7-best.txt", "r8-best.txt")
s = s.replace("round-7", "round-8")
s = s.replace("Round 7", "Round 8")
s = s.replace("round 7", "round 8")

# --- objective: pure final maximization --------------------------------------
rep("""  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  const excess = r.ddPpm > DD_CAP_PPM ? r.ddPpm - DD_CAP_PPM : 0n;
  r.score = r.score - 5_000_000n * excess;
  return r;""",
"""  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  r.score = r.finalBtc;
  return r;""")

# --- tracker: feasible -> best-by-score ---------------------------------------
rep("if (r.ddPpm <= DD_CAP_PPM && trueScore(r) > trueScore(fR)) {",
    "if (trueScore(r) > trueScore(fR)) {")
rep("if (fFin.result.ddPpm <= DD_CAP_PPM && trueScore(fFin.result) >= trueScore(fR)) {",
    "if (trueScore(fFin.result) >= trueScore(fR)) {")
s = s.replace("round-8 FEASIBLE best", "round-8 SCORE best")
s = s.replace("`  FEASIBLE best (dd<=5000): ${trueScore(fR) > 0n ? describe(fR) + \" decisions=\" + decisionGis(fAct).length : \"NONE FOUND\"}`",
              "`  SCORE best: ${trueScore(fR) > 0n ? describe(fR) + \" decisions=\" + decisionGis(fAct).length : \"NONE FOUND\"}`")
s = s.replace("gate not cleared (need > 1.4297): feasible best",
              "gate not cleared (need > 1.4297): score best")

# --- extra seeds ---------------------------------------------------------------
rep("""    const r6Dec = listToDec(loadScheduleFile(`${repoDir}/rounds/r6-best.json`));
    seeds.push({ label: "r6best", ...r6Dec });""",
"""    const r6Dec = listToDec(loadScheduleFile(`${repoDir}/rounds/r6-best.json`));
    seeds.push({ label: "r6best", ...r6Dec });
    const r7Dec = listToDec(loadScheduleFile(`${repoDir}/rounds/r7-penalized.json`));
    seeds.push({ label: "r7penalized", ...r7Dec });""")
rep('addSeed("pack-overlap-c", greedyPackSeed(mulberry32(seedBase + 206), 0.001, 200, 48, 5));',
    'addSeed("pack-overlap-c", greedyPackSeed(mulberry32(seedBase + 206), 0.001, 200, 48, 5));\n'
    '    addSeed("pack-overlap-d", greedyPackSeed(mulberry32(seedBase + 207), 0.001, 400, 52, 5));')

open(p, "w").write(s)
print("patched optimize8.ts (final-max objective + score tracker) OK")
