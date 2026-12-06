// main.ts — BTC Ledger entrypoint.
//
// Protocol (kit RULES.txt / protocol.schema.json): read one JSON candle
// per line from stdin, write exactly one JSON decision per line to
// stdout, exit when stdin reaches EOF. Prices arrive as decimal integer
// strings in pBTC per whole unit and are handled as BigInt end to end;
// the trading logic itself lives in strategy.ts.
//
// The reader is a plain byte-buffer line splitter over process.stdin —
// no readline conveniences, no dependencies, nothing that can reorder,
// batch or drop a line: every input line is answered before the next
// chunk is processed, and the process ends naturally at EOF, well
// inside the kit's time budget (the whole practice window is 864 lines
// of trivial integer arithmetic).

import { LedgerBot, type Candle } from "./strategy.ts";

const bot = new LedgerBot();

// Guard: a malformed line must never kill the process. An unanswered
// step only loses one trade; a dead process forfeits every remaining
// step, so any parse/BigInt failure degrades to a hold for that line.
function answer(line: string): string {
  try {
    return answerValid(line);
  } catch {
    return '{"action":"hold"}';
  }
}

function answerValid(line: string): string {
  const raw = JSON.parse(line) as {
    asset: string;
    t: number;
    open: string;
    close: string;
  };
  const candle: Candle = {
    asset: raw.asset,
    t: raw.t,
    o: BigInt(raw.open),
    c: BigInt(raw.close),
  };
  return bot.onCandle(candle);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line.length > 0) process.stdout.write(answer(line) + "\n");
    nl = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  const line = buffer.trim();
  if (line.length > 0) process.stdout.write(answer(line) + "\n");
});
