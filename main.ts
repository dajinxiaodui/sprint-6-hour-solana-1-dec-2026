// Entry for u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7:
// a paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thin entrypoint: speaks the replay protocol over stdin/stdout (the harness
// sends one JSON line per message -- hello, then batch, then done -- and this
// bot answers every batch with one reply line carrying its orders), and hands
// each batch to the momentum strategy in strategy.ts. Runs on Node 22.18+
// with nothing to install, only the Node standard library.
//
// The strategy, in one paragraph: fresh pump.fun curves are mostly noise
// and chasing their spikes buys the top, so the bot buys pullbacks instead
// -- a curve that has lived a little, fallen at least 20% off its recent
// high, and shows buy flow returning in the last few slots. It starts small
// (0.05 SOL), adds only while buy flow stays strong, and exits on a stop
// loss, a trailing stop once the trade is up, a take-profit, a fade in buy
// flow, or a time limit -- losers are cut fast and the rare recovery runner
// is allowed to run. A small probe mechanism keeps the run above the
// guardrail of 20 distinct coins when dip entries alone fall behind pace.
//
// Deterministic by construction: no clock, no randomness, no network -- two
// runs on the same data produce the same action log.

import { createInterface } from "node:readline";
import { createBot, DEFAULT_PARAMS, type Batch } from "./strategy.ts";

const bot = createBot(DEFAULT_PARAMS);

let sawHello = false;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  if (line.trim() === "") return;
  let msg: { type: string; seq?: number };
  try {
    msg = JSON.parse(line) as { type: string; seq?: number };
  } catch {
    return;
  }
  if (msg.type === "hello") {
    sawHello = true;
    return;
  }
  if (msg.type === "batch") {
    const batch = msg as unknown as Batch;
    const orders = bot.onBatch(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
});
rl.on("close", () => process.exit(sawHello ? 0 : 0));
