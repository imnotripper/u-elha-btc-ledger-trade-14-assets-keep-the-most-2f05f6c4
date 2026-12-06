#!/usr/bin/env python3
"""Turn optimize6.ts (fresh-lineage, score objective) into optimize7.ts
(DD-capped objective: maximize final balance subject to max DD <= 5000 ppm).

- ev() rewrites .score to the capped objective (finalBtc when feasible,
  0 when infeasible) and stashes the true kit score in .trueScore.
- All search comparisons keep using .score (now the capped objective).
- All reporting / gate checks use trueScore(r).
- Adds a `repair` command: greedily delete single decisions from a seed
  schedule until max DD <= 5000 ppm, then hill-climb under the capped
  objective.
"""
import sys

p = "optimize7.ts"
s = open(p).read()

def rep(old, new, count=0):
    global s
    n = s.count(old)
    assert n > 0, f"NOT FOUND: {old[:90]!r}"
    s = s.replace(old, new, count if count else -1)

# --- renames ---------------------------------------------------------------
s = s.replace("optimize6.ts", "optimize7.ts")
s = s.replace("R6BEST", "R7BEST")
s = s.replace("r6-best", "r7-best")
s = s.replace("round-6", "round-7")
s = s.replace("Round 6", "Round 7")
s = s.replace("round 6", "round 7")

# --- DD cap + trueScore helper ---------------------------------------------
rep("const GATE_SCORE = 1_429_700_000_000n;",
    "const GATE_SCORE = 1_429_700_000_000n;\n"
    "const DD_CAP_PPM = 5000n;\n"
    "\n"
    "// Round 7 objective: maximize final balance subject to max drawdown <= 5000 ppm.\n"
    "// ev() rewrites .score to the capped objective (finalBtc when feasible, 0\n"
    "// otherwise) and stashes the true kit score in .trueScore. Search code keeps\n"
    "// comparing .score; reporting and gate checks must use trueScore(r).\n"
    "const trueScore = (r: EvalResult): bigint => (r as any).trueScore ?? r.score;")

# --- ev(): capped objective -------------------------------------------------
rep("""function ev(act: Int8Array, pct: Int16Array): EvalResult {
  evalCount += 1;
  return fastEval(act, pct);
}""",
"""function ev(act: Int8Array, pct: Int16Array): EvalResult {
  evalCount += 1;
  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  r.score = r.ddPpm <= DD_CAP_PPM ? r.finalBtc : 0n;
  return r;
}""")

# --- describe(): show the TRUE score ---------------------------------------
rep("return `score=${btcString(r.score)} final=${btcString(r.finalBtc)}",
    "return `score=${btcString(trueScore(r))} final=${btcString(r.finalBtc)}")

# --- saveBest beats/gate lines: use trueScore ------------------------------
rep('beats_incumbent=${gR.score > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${gR.score > RANK1_SCORE ? "yes" : "no"} ',
    'beats_incumbent=${trueScore(gR) > INCUMBENT_SCORE ? "yes" : "no"} beats_rank1=${trueScore(gR) > RANK1_SCORE ? "yes" : "no"} ')
rep('gate_cleared=${gR.score > GATE_SCORE ? "yes" : "no"} source=',
    'gate_cleared=${trueScore(gR) > GATE_SCORE ? "yes" : "no"} source=')

# --- final reporting lines (campaign + annealSearch, identical text) --------
rep("console.log(gR.score > GATE_SCORE ? `GATE CLEARED (> 1.4297): ${btcString(gR.score)}` : `gate not cleared (need > 1.4297): best ${btcString(gR.score)}`);",
    "console.log(trueScore(gR) > GATE_SCORE ? `GATE CLEARED (> 1.4297): ${btcString(trueScore(gR))}` : `gate not cleared (need > 1.4297): best ${btcString(trueScore(gR))}`);")
rep("console.log(gR.score > INCUMBENT_SCORE ? `beats incumbent: YES (+${btcString(gR.score - INCUMBENT_SCORE)} BTC)` : `beats incumbent: no (${btcString(INCUMBENT_SCORE - gR.score)} BTC behind)`);",
    "console.log(trueScore(gR) > INCUMBENT_SCORE ? `beats incumbent: YES (+${btcString(trueScore(gR) - INCUMBENT_SCORE)} BTC)` : `beats incumbent: no (${btcString(INCUMBENT_SCORE - trueScore(gR))} BTC behind)`);")
rep("console.log(gR.score > RANK1_SCORE ? `beats rank 1 (1.429529): YES` : `beats rank 1 (1.429529): no`);",
    "console.log(trueScore(gR) > RANK1_SCORE ? `beats rank 1 (1.429529): YES` : `beats rank 1 (1.429529): no`);")

# --- repair command ---------------------------------------------------------
repair_fn = '''
// ---------------------------------------------------------------------------
// Round 7 repair: greedily delete single decisions from a seed schedule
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

'''
marker = "// ---------------------------------------------------------------------------\n\nconst cmd = process.argv[2] ?? \"validate\";"
assert marker in s, "CLI marker not found"
s = s.replace(marker, repair_fn + marker)

rep('''} else if (cmd === "anneal") {''',
    '''} else if (cmd === "repair") {
  const inPath = process.argv[3];
  const outPath = process.argv[4] ?? `${repoDir}/rounds/r7-repaired.json`;
  repair(inPath, outPath);
} else if (cmd === "anneal") {''')

open(p, "w").write(s)
print("patched optimize7.ts OK")
