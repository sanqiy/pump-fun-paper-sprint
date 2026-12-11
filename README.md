# pump-fun-paper-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sanqiy/pump-fun-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sanqiy/pump-fun-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of live pump.fun bonding-curve events, scored by net PnL.

## Strategy: early momentum snipe with fast exits

Most pump.fun coins die within minutes; a few run 10–100x. The edge is many small, early, diversified shots with losers cut fast:

- **Early-snipe entry** — a curve in its first 5 trades with at least 3 buy trades, ≥ 0.5 SOL net buy flow and ≥ 1 SOL real reserves: broad early interest while the price has barely moved. Size: 0.02 SOL.
- **Momentum-snipe entry** — a young curve (3–60 trades) whose price rose ≥ 5% over its last 5 trades on net buy flow, with enough real SOL reserve that the 1%-of-reserve size cap still allows a ≥ 0.02 SOL buy. Size: 0.05 SOL.
- **Breakout entry** — an established curve (≥ 15 trades) up ≥ 30% over its last 20 trades on net buy flow, with ≥ 10 SOL real reserves. Size: 0.10 SOL.
- **Exits (whole position)** — take profit +50%, stop loss −25%, and a tight trailing stop (3% below the peak once the peak is +2%) that does most of the selling: it banks small gains before the usual pump-and-dump retrace. Time exit after ~24 min if flat, hard exit after ~48 min. A 900-slot cooldown after selling a mint prevents immediate re-entry.
- **Risk controls** — at most 5 open positions, at most 2 new buys per batch, every buy ≥ 0.012 SOL (above the 0.01 SOL round-trip bar), sized under the harness's per-mint cap and free cash.

## How it runs

`main.ts` is a single self-contained file (no dependencies, no build step) that speaks the `agent-fun/replay/v2` protocol directly on stdin/stdout: it reads `hello` / `batch` / `done` JSON lines and writes exactly one `reply` per batch. All decisions are pure functions of the messages seen — no clock, no randomness — so two runs produce byte-identical action logs. Diagnostics go to stderr; stdout carries replies only.

```
node main.ts   # the grader runs it as `node /bot/main.ts` (Node >= 22.6)
```

## Files

- `main.ts` — the bot (wire protocol + strategy)
- `README.md` — this file
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the entry wallet

## License

MIT — see [LICENSE](LICENSE).
