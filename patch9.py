#!/usr/bin/env python3
"""Turn optimize8.ts (final-max objective) into optimize9.ts (round 9).

Round 8's verdict: 20.1M final-only candidates never beat the DP seed's
final 1.437271942784 — the full-switch bound is CONFIRMED by direct
attack. Round 9 therefore returns to the TRUE SCORE objective but keeps
round 8's full seed set (incumbent + r6best + r7penalized DD-5195
structure + pack-overlap-d) and runs a longer 3600s campaign: the
r7-penalized basin (lowest DD near the top) gets a full GA + anneal
treatment under the true-score objective, which rounds 7 (penalized
objective) and 8 (final objective) never gave it.
"""
p = "optimize9.ts"
s = open(p).read()

s = s.replace("optimize8.ts", "optimize9.ts")
s = s.replace("R8FINAL_TXT", "R9FINAL_TXT")
s = s.replace("R8FINAL", "R9FINAL")
s = s.replace("R8BEST_TXT", "R9BEST_TXT")
s = s.replace("R8BEST", "R9BEST")
s = s.replace("r8-finalmax.json", "r9-finalmax.json")
s = s.replace("r8-finalmax.txt", "r9-finalmax.txt")
s = s.replace("r8-best.json", "r9-best.json")
s = s.replace("r8-best.txt", "r9-best.txt")
s = s.replace("round-8", "round-9")
s = s.replace("Round 8", "Round 9")
s = s.replace("round 8", "round 9")
s = s.replace("penalized best", "final best")

old = """  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  r.score = r.finalBtc;
  return r;"""
new = """  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  return r;"""
assert s.count(old) == 1, "ev() final-max block not found"
s = s.replace(old, new)

open(p, "w").write(s)
print("patched optimize9.ts (true-score objective, round-8 seed set) OK")
