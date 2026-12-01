# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Xiobaisme/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Xiobaisme/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

DipSlam — a patient dip-swing trader for Coinbase Wrapped BTC (CBBTC) against USDC, entered in the [btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000) bounty on make.fun.

## Run it

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>

## How it works

- **Core (dip-swing):** when the close sits 20 bps or more below the mean of the last 30 closes, buy $100 tranches, up to 10 ($1,000), one or two per bar while the price stays at or below the first buy's price (ladder down into the dip, never chase a rising price). Sell the whole position, two tranches a bar, once the close reaches 50 bps above the quantity-weighted average buy price. The exit is latched, so a pullback mid-exit never strands tranches.
- **Re-entry guard:** after a take-profit exit, no new dip-buy until the price recovers above the exit trigger, or 120 bars have passed. A dip that keeps sliding is a falling knife, not a bargain.
- **Micro-grid:** one $100 tranche at a time on a 10 bps grid around the mean of the last 100 closes, exiting 2 levels (+20 bps) above its buy level, and only while the close is above the 60-bar mean. It keeps the entry above the 20-trade bar on quiet windows and never trades a downtrend.
- **No stop-loss:** on these windows the normal 100-200 bps oscillation is as wide as the trends, so every stop in the 50-160 bps range was tested and lost money to whipsaw on the dev window. The position cap ($1,000) and the 25% drawdown guardrail bound the risk instead.

## Why this shape

The previous 4-hour race (29 Nov) was won by dip-buyers, and lost by the fixed-level grid bot it replaced here: that bot sold 6 of 10 tranches into a bounce, then held the other 4 into a -188 bps slide and finished -$14.12. The dip-swing shape is built for exactly that window: one patient swing, full size, latched exit, and a guard that refuses to re-buy the same slide.

## Backtest (dev window, faithful integer replay of the harness fill model)

| window | net PnL | trades | maxDD |
|---|---|---|---|
| dev (1,440 bars) | +$19.41 | 109 | 2.09% |
| 29 Nov race window (240 bars) | +$3.49 | 23 | 0.0% |
| shuffled 60-min blocks (3 seeds) | +$8.06 / +$4.34 / +$19.29 | 40–144 | — |

On 240-bar slices of this dev window (step 10, n=121): 63% meet the trade bar with a positive PnL, 74% positive overall, median +$2.46, max +$11.64.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, BigInt math only: no clock, no randomness, no network).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
- `LICENSE` — MIT.
