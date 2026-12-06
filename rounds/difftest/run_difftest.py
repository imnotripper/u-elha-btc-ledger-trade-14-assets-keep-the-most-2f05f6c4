import json, re, subprocess, sys

BOT = '.'
KIT = 'u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit'
prefix = open('/tmp/simtest/prefix.txt').read()
suffix = open('/tmp/simtest/suffix.txt').read()

def fasteval(path):
    r = subprocess.run(['node', 'optimize11.ts', 'anneal', path, '1', '999', '/tmp/dt-out.json'],
                       capture_output=True, text=True, timeout=120)
    m = re.search(r'anneal seed: score=([\d.]+) final=([\d.]+) ddPpm=(\d+) trades=(\d+).*?fees=([\d.]+) rejected=(\d+)', r.stdout)
    assert m, f"fastEval parse failed for {path}:\n{r.stdout[-500:]}\n{r.stderr[-300:]}"
    return dict(score=float(m.group(1)), final=float(m.group(2)), dd=int(m.group(3)),
                trades=int(m.group(4)), fees=float(m.group(5)), rejected=int(m.group(6)))

def gradelocal(sched):
    rows = ",\n".join(f'  [{d["t"]}, "{d["asset"]}", "{d["act"]}", {d["pct"]}]' for d in sched)
    open('strategy.ts', 'w').write(prefix + rows + suffix)
    subprocess.run(['node', f'{KIT}/cli/makefun.mjs', 'grade-local', '--kit', KIT, '--bot', BOT,
                    '--driver', 'process', '--worktree', '--save', '/tmp/dt-grade'],
                   capture_output=True, text=True, timeout=300)
    res = json.load(open('/tmp/dt-grade/result.json'))
    mt = res['performance']['metrics']
    return dict(score=int(mt['score_pbtc']) / 1e12, final=int(mt['final_pbtc']) / 1e12,
                dd=int(mt['drawdown_ppm']), trades=int(mt['trades']),
                fees=int(mt['fees_pbtc']) / 1e12, rejected=int(mt['rejected']))

fails = 0
for nn in range(1, 16):
    name = f'sched-{nn:02d}'
    sched = json.load(open(f'rounds/difftest/{name}.json'))
    subprocess.run(['git', 'checkout', '--', 'strategy.ts'], check=True)  # anneal's validate() reads the incumbent from strategy.ts
    fe = fasteval(f'rounds/difftest/{name}.json')
    gl = gradelocal(sched)
    keys = ['score', 'final', 'dd', 'trades', 'fees']
    bad = [k for k in keys if abs(fe[k] - gl[k]) > (0 if k in ('dd', 'trades') else 1e-12)]
    status = 'MATCH' if not bad else f'DIVERGE on {bad}'
    if bad: fails += 1
    print(f"{name}: {status}  score={gl['score']:.12f} final={gl['final']:.12f} dd={gl['dd']} trades={gl['trades']} "
          f"fees={gl['fees']:.12f} | fastEval rej={fe['rejected']} grade rej={gl['rejected']}", flush=True)
print('RESULT:', 'ALL 15 MATCH' if fails == 0 else f'{fails} DIVERGENCES')
