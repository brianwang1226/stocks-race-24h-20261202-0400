# Stocks 24h Race Bot

A trading bot for the make.fun bounty
[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400):
it trades four tokenized US stocks and ETFs (NVDAx, QQQx, SPYx, TSLAx)
against USDC, minute by minute, with $1,000 of paper money. Simulation
only — no real money is traded.

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/brianwang1226/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/brianwang1226/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

## Strategy

Multi-asset momentum (`main.ts`, Node 22, standard library only), one
independent leg per asset, all in exact integer math — adapted from the
BTC 24h race strategy v2 (45-minute momentum, tranches, no scalping),
retuned for four stocks, 10 bps fee + 5 bps slippage and a $1,000 start.

- **Entries:** 60-bar momentum per asset, three tranches — a third of the
  asset's $500 allocation when the 60-bar return tops +0.20%, the next
  third at +0.40%, the last at +0.60%.
- **Exit:** the whole position when the close retraces 0.80% below the
  peak since entry (trailing stop).
- **Hours:** trades only 08:00–22:00 UTC (bar time). The underlying US
  market is closed overnight, so overnight pool moves are noise; paying
  ~42 bps a round trip to trade noise loses money.
- **No scalping, no shorts, no leverage.** At most $500 (50%) in any one
  asset.

## Why this shape

The dev window is choppy: all four stocks end only +0.15% to +1.33%,
and the kit's own momentum baseline loses −$36.40 (75 trades) while
ema-cross loses −$64.77 (175 trades). Frequent trading bleeds fees, so
entries wait for a real move and exits let winners run. Three small
tranches beat two big ones on this window (+$2.67 vs −$3.72), and the
hours filter matters: the same bot with no filter scores −$0.89. This
variant was chosen over a +$5.28 one (1.00% trail) because it makes 34
trades vs 23 — the race guardrail needs at least 20 trades on the unseen
race window, and 34 leaves margin if race day is quieter.

## Dev backtest (kit's frozen 24-hour window, official grader)

- Net PnL: **+$2.6650** (passes the dev gate, PnL > $0)
- Trades: **34** (bar: at least 20 on the race window)
- Max drawdown: **1.96%** (limit 25%)
- Fees: $6.73, win rate 32%, 0 rejected orders
- Per asset: NVDAX +$1.83 (25 trades), TSLAX +$2.09 (6), QQQX −$0.43 (2),
  SPYX −$0.82 (1)
- Deterministic: two grade-local runs give byte-identical action logs
  (`action_log_sha256 5b17ad1b1364662e886f846af6488986227d2ef4d6f81301eb4ea1717ceb1dc2`).

Run it with `node main.ts`. It speaks `agent-fun/bars-replay/v1` on stdin
and stdout: one JSON line per minute in, one reply out.
