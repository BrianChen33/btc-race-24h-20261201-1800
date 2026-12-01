# btc-race-24h-20261201-1800

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/BrianChen33/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/BrianChen33/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A bot for [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800) (make.fun, $100, top 50 paid). It trades Coinbase Wrapped BTC (cbBTC) on 1-minute bars with $1,000 of paper money, long only, for the highest net PnL over 24 hours.

## Strategy

- **One 25% purchase:** $250 of cbBTC on the first tradable bar; the other $750 stays in cash. Sizing first bounds what a bad day can cost — a 5% BTC fall costs ~$12.50 at this size, before execution costs. The previous round's lesson was that a full-size hold eats a falling day in full.
- **One defensive exit, and only one:** at completed 15-minute boundaries, once 60 bars of history exist, the trailing-hour return (latest close vs the close 60 bars earlier) is checked. When it is below −0.5% at two consecutive assessments, the whole position is sold and the bot stays in cash.
- **No scalping, no repeated dip-buying, no re-entry** after the exit.
- **Rejected orders are retried:** a rejected buy is re-issued every bar until it fills (a rejection is not the required fill); a rejected sell is re-issued every bar until it fills, so a gap at the exit cannot strand the position. `max_slippage_bps` is 500 on both sides.
- **Deterministic:** no clock, no environment, no randomness — every decision is a pure function of the bars and fills received, in integer arithmetic only.

## Measured on the frozen dev window

Local `grade-local` (see NOTES.md for the full tables, including stress tapes):

| Check | Result |
|---|---|
| Dev net PnL | +$6.54 (gate: > $0) |
| Dev trades | 2 (buy + exit on the dev window's late dip; the plain hold scores +$6.83) |
| Dev max drawdown | −0.45% (guardrail: ≤ 25%) |
| Dev fees | $0.20 |
| Half depth / doubled fees (chosen variant) | still +$6.36 / +$6.33 |
| Steady −5 bps/bar decline | exit limits the loss to −$9.68 vs −$128.48 holding |
| −20% crash over the window | −$3.10 vs −$50.36 holding |
| Sharp fall + full V-recovery | −$3.10 vs −$0.50 holding (the exit's known cost) |
| Single −8% gap | −$20.42, same as holding (a gap cannot be exited) |

## Run

Node 22, standard library only (plus the vendored kit shim):

```sh
node main.ts
```

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout via `vendor/makefun-bars.ts` (the kit SDK shim, copied byte-identical).
