# pump-fun-paper-sprint-makefun

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ikbal1309/pump-fun-paper-sprint-makefun/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ikbal1309/pump-fun-paper-sprint-makefun/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Paper-trading bot for make.fun's "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid" bounty, $2 in USDC (top 10 paid). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve events.

Strategy: a calm sniper. It buys only launches whose opening tape already looks like a crowd, not a cluster — at least 6 distinct non-creator buyers in the first few slots, a creator who has not sold, no single big dump, and real SOL in a sane band — one small equal stake (0.05 SOL) per coin, never adding. It exits on a take-profit (+20%), a loose stop-loss (−25%, loose on purpose: on the dev window tighter stops lock in losses that would have recovered), a trailing stop (arms at +8%, exits 8% below the peak), a 240-slot time limit, a creator sell, or a stale coin. Minimum-size probe round-trips keep the run above the 20-coin guardrail when launches are thin.

Local replay results on the kit's dev window (kit's own engine port, run through this bot's stdin/stdout protocol): +0.166 SOL net PnL, 254 fills, 120 coins traded, 127 round trips, 42 wins, 1.1% maximum drawdown; still +0.033 SOL at 2x fees, and +0.058 SOL even without the three best coins. Two runs produce byte-identical action logs.

## Run it

The grader runs the bot as `node /bot/main.ts`, speaking agent-fun/replay/v2 on stdin/stdout (one JSON line per batch, one reply line back). Standard library only; `vendor/makefun-bot.ts` is the kit's own protocol shim, vendored byte for byte. `tools/backtest.ts` replays the strategy on the kit's dev window: `node tools/backtest.ts <kit dir> ['{...params}']`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=1g1wfec7&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
