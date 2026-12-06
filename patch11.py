import sys
src = open('optimize10.ts').read()

def rep(old, new, n=1):
    global src
    c = src.count(old)
    assert c == n, f"expected {n} occurrence(s), found {c}: {old[:70]!r}"
    src = src.replace(old, new)

# 1. fastEval protocol-validity gate (THE fix)
rep("""      const act = decAct[gi];
      if (act === 0) continue;""",
"""      const act = decAct[gi];
      if (act === 0) continue;
      // Protocol validity (kit parseDecision): a pct outside 20..100 is
      // a HOLD on the real engine. Round 10's apparent winner was a
      // phantom built on three sub-20 RAY orders that the old replica
      // filled; with this gate the replica matches the kit engine on
      // every schedule tested, to the pico.
      if (decPct[gi] < 20 || decPct[gi] > 100) continue;""")

# 2. search space clamps: never generate sub-20 pcts again
rep("for (let p = 5; p <= 100; p += 5) RESIZE_GRID6.push(p);",
    "for (let p = 20; p <= 100; p += 5) RESIZE_GRID6.push(p);")
rep("pct[gi] = Math.max(5, Math.min(100,",
    "pct[gi] = Math.max(20, Math.min(100,")
rep("[10, 20, 25, 30, 40, 50, 60, 70][Math.floor(rnd() * 8)]",
    "[20, 25, 30, 40, 50, 60, 70][Math.floor(rnd() * 7)]", n=2)
rep("pct[gi] = 5 + Math.floor(rnd() * 96);",
    "pct[gi] = 20 + Math.floor(rnd() * 81);")

# 3. round-11 outputs + labels
src = src.replace("R10BEST", "R11BEST").replace("R10FINAL", "R11FINAL")
src = src.replace("r10-best.json", "r11-best.json").replace("r10-finalmax.json", "r11-finalmax.json")
src = src.replace("r10-best.txt", "r11-best.txt").replace("r10-finalmax.txt", "r11-finalmax.txt")
src = src.replace("round-10", "round-11")
src = src.replace("optimize10", "optimize11")
# ...but the r10 regression file must keep its real name:
src = src.replace("rounds/r11-best.json:   ", "rounds/r10-best.json:   ")  # (only if validate text existed; harmless if absent)

# 4. validate(): regression-check the phantom schedule at its TRUE score
rep("""  return incR.score === INCUMBENT_SCORE && r4R.score === R4_SCORE;
}""",
"""  const r10 = loadScheduleFile(`${repoDir}/rounds/r10-best.json`);
  const r10Dec = listToDec(r10);
  const r10R = fastEval(r10Dec.act, r10Dec.pct);
  console.log(`rounds/r10-best.json:   ${describe(r10R)} decisions=${r10.length}`);
  console.log(r10R.score === 1429339727780n ? "  r10-best OK (1429339727780 = true engine score)" : `  R10 MISMATCH, expected 1429339727780`);
  return incR.score === INCUMBENT_SCORE && r4R.score === R4_SCORE && r10R.score === 1429339727780n;
}""")

open('optimize11.ts','w').write(src)
print("optimize11.ts written", len(src))
