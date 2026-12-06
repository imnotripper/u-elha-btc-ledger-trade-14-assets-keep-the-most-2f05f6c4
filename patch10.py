#!/usr/bin/env python3
"""Turn optimize9.ts (true score) into optimize10.ts (round 10: CORRIDOR).

Bro's reframed target (2026-12-05 18:02 WIB): his 1.4350 was an
anticipation buffer — the real goal is to EXCEED the field and hold
rank 1. Operational target: score >= 1.4296 (above the current
1.429525-1.429529 cluster, inside the practical ceiling band
1.42955-1.42965). Gemini's corridor math (verified): at final 1.4372,
score 1.4296 needs DD <= 5288 ppm; at the bound final 1.437272,
DD <= 5338 ppm. Our incumbent (final 1.437153, DD 5312) sits just
outside the winning sliver: it needs DD <= 5254 at its final, or
final >= 1.437236 at its DD.

Round 10 searches that sliver directly: the objective is the true
score with a steep penalty for final < 1.4372 BTC, so the population
lives on the max-final ridge while drawdown gets squeezed — the
intersection rounds 7 (DD from below) and 8 (final from above) never
searched. Trackers unchanged: best by TRUE score -> r10-best.json,
best by final -> r10-finalmax.json.
"""
p = "optimize10.ts"
s = open(p).read()

s = s.replace("optimize9.ts", "optimize10.ts")
s = s.replace("R9FINAL_TXT", "R10FINAL_TXT")
s = s.replace("R9FINAL", "R10FINAL")
s = s.replace("R9BEST_TXT", "R10BEST_TXT")
s = s.replace("R9BEST", "R10BEST")
s = s.replace("r9-finalmax.json", "r10-finalmax.json")
s = s.replace("r9-finalmax.txt", "r10-finalmax.txt")
s = s.replace("r9-best.json", "r10-best.json")
s = s.replace("r9-best.txt", "r10-best.txt")
s = s.replace("round-9", "round-10")
s = s.replace("Round 9", "Round 10")
s = s.replace("round 9", "round 10")

old = """  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  return r;"""
new = """  const r = fastEval(act, pct);
  (r as any).trueScore = r.score;
  const FLOOR = 1437200000000n;
  if (r.finalBtc < FLOOR) r.score = r.score - (FLOOR - r.finalBtc) * 50n;
  return r;"""
assert s.count(old) == 1, "ev() true-score block not found"
s = s.replace(old, new)

open(p, "w").write(s)
print("patched optimize10.ts (corridor objective) OK")
