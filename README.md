# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akhmadfitriyanramadhan23-wq/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akhmadfitriyanramadhan23-wq/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Entry for the make.fun bounty
[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400):
trade NVDAX, QQQX, SPYX and TSLAX against USDC, minute by minute, starting from
$1,000 paper. $100 prize, 50 paid places (1st $20).

## The bot

**Dip Ladder** — a mean-reversion bot, in `main.ts` (Node 22, stdlib only, no
network). It watches a 30-bar EMA of each symbol's closes, buys when the close
drops a volatility-sized step below that EMA (NVDAX 0.45%, TSLAX 0.25%, QQQX and
SPYX 0.15%), adds up to two more $200 rungs if the dip deepens, and sells the
whole position when the price climbs back to 0.4% above the EMA with a profit,
when it makes 0.9%, loses 2%, sits 240 bars, or when the window is nearly over
(no new entries after bar 1350, everything sold from bar 1400).

Why it works: a full round trip costs ~42 bps in fees, slippage and pool
impact, so a trade has to catch a move clearly bigger than that — buying a dip
and selling past the average clears roughly 0.55–0.85% of gross move. The four
symbols get different dip sizes because they move differently: NVDAX is the
wild one, QQQX/SPYX barely move, so a dip that far on them is rare and reverts
hard. Selling at the EMA itself was tested and loses money — the rebound
overshoots the average, so the exit waits for EMA + 0.4%.

## Dev-window result (kit grade, local)

- Net PnL: **+$11.46 USDC** on the published dev window (1,440 one-minute bars)
- Trades: **30** (≥ 20 guardrail, with margin)
- Max drawdown: **0.40%** (guardrail allows 25%)
- Fees paid: $6.63; win rate 83.3%; all four symbols profitable

For comparison, on the same dev window the kit's house baselines score:
buy-and-hold +$1.96 (4 trades), momentum −$36.40, ema-cross −$64.77,
rsi-bollinger −$31.87, adx-momentum −$54.51, hold-cash $0.00.

The strategy was checked across neighbouring parameter choices (dip sizes,
EMA length, stake, take-profit, exit overshoot, max hold): every neighbour
stays profitable (+$7 to +$13, 20–37 trades, drawdown under 1%), so the bot
is not balanced on a single lucky threshold.

## Layout

- `main.ts` — the bot (the entrypoint the grader runs as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's protocol shim
- `LICENSE` — MIT
- `.makefun/owner.json` — wallet claim file

## Run it locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this directory> --driver process
```

Fully deterministic: every decision is a pure function of the bars received.
No wall clock, no environment, no randomness — two runs on the same window
produce byte-identical action logs.
