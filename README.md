# Sprint 6-Hour Solana Memecoin Paper-Trading Bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/dajinxiaodui/sprint-6-hour-solana-1-dec-2026/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/dajinxiaodui/sprint-6-hour-solana-1-dec-2026/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for make.fun's
[$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
bounty. It trades 10 SOL of paper money on a 6-hour replay of Solana
memecoin (pump.fun bonding-curve) data, speaking the `agent-fun/replay/v2`
protocol over stdin/stdout.

## Strategy

Fresh pump.fun curves are mostly noise, so the bot waits until a curve has
lived a little, then buys only on real crowd momentum: several distinct
buyers pushing net SOL in, price climbing and holding near its recent high,
with the newer half of the tape stronger than the older half. It starts
small (0.2 SOL), adds only while the price keeps rising (up to 0.4 SOL per
position), and exits on a stop loss, a trailing stop once the trade is up,
a fade in buy flow, or a time limit — losers are cut fast and the rare
runner is allowed to run. A small probe mechanism keeps the run above the
guardrail of 20 distinct coins when momentum entries alone fall behind
pace. Deterministic: no clock, no randomness, no network — two runs on the
same data produce the same action log.

## Run it

`main.ts` runs on Node 22.18+ (the grader runs Node 22.23.4), with nothing
to install — only the Node standard library:

```sh
node main.ts
```

It reads `hello` / `batch` / `done` JSON lines on stdin and writes one
`reply` JSON line per batch on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=qtgxrqfw&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
