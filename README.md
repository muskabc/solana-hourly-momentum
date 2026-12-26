# solana-hourly-momentum

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/muskabc/solana-hourly-momentum/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/muskabc/solana-hourly-momentum/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for hourly Solana token bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), speaking the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout with no dependencies
beyond Node builtins.

## Strategy

- Opens with a diversified equal-weight basket at 60% exposure, so the first
  hours carry diversified beta without being fully exposed before any trend
  is observable.
- Every 18 bars it rotates toward the symbols with the strongest
  risk-adjusted momentum (12h and 24h log returns, scaled by each symbol's
  own hourly volatility), weighting picks by a soft softmax capped at 23%
  per symbol.
- Total exposure follows the universe-wide median 12h trend: near-fully
  invested in a broad uptrend, mostly cash in a broad downtrend.
- Turnover is deliberately low — an 18-bar cadence, a 6%-of-equity no-trade
  band, per-symbol cooldowns, and smoothed targets — so fees and modelled
  slippage are paid only for persistent trends, not noise. A catastrophe
  stop exits any position worth under 85% of its cost.
- Pure function of the bars seen: no clock, no randomness, no network, no
  environment reads, so two replays produce byte-identical action logs.

On the kit's dev window it finished at -525.17 USDC net PnL over 31 trades
(guardrails met, replay reproduced byte for byte), against roughly -858 USDC
for equal-weight buy-and-hold over the same window.

## Run it

Requires Node 22.18 or later (TypeScript runs as-is):

```sh
node main.ts
```

The bot reads one JSON line at a time from stdin — a `hello`, then a `batch`
per hourly bar, then `done` — and writes one `reply` line of orders per
batch to stdout. To grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process --worktree
```

Entered on [make.fun](https://make.fun/?ref=a4mjt6w8&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards.
