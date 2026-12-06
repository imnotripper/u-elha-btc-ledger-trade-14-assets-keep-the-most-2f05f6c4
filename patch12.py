src = open('optimize11.ts').read()

def rep(old, new, n=1):
    global src
    c = src.count(old)
    assert c == n, f"expected {n}, found {c}: {old[:70]!r}"
    src = src.replace(old, new)

# Angle 1: drop the corridor penalty — pure true score everywhere.
rep("""  (r as any).trueScore = r.score;
  const FLOOR = 1437200000000n;
  if (r.finalBtc < FLOOR) r.score = r.score - (FLOOR - r.finalBtc) * 50n;
  return r;""",
"""  (r as any).trueScore = r.score;
  // Round 12 (Bro's angle 1): NO corridor penalty. In rounds 10-11 the
  // 50x final-floor penalty bred the incumbent's own DD-5312
  // neighbourhood out of the GA population, even though beating rank 1
  // only needs ~1.42953 — e.g. final 1.43722 at DD 5325 scores 1.42957.
  // The DD 5301-5340 pocket was never explored by guided search.
  return r;""")

src = src.replace("R11BEST", "R12BEST").replace("R11FINAL", "R12FINAL")
src = src.replace("r11-best.json", "r12-best.json").replace("r11-finalmax.json", "r12-finalmax.json")
src = src.replace("r11-best.txt", "r12-best.txt").replace("r11-finalmax.txt", "r12-finalmax.txt")
src = src.replace("round-11", "round-12")
src = src.replace("optimize11", "optimize12")
open('optimize12.ts','w').write(src)
print("optimize12.ts written", len(src))
