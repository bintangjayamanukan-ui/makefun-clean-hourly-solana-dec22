# Clean Hourly Solana Paper Bot (Dec 22)

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/bintangjayamanukan-ui/makefun-clean-hourly-solana-dec22/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/bintangjayamanukan-ui/makefun-clean-hourly-solana-dec22/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

Deterministic paper-trading bot for the make.fun `solana-bars-1h` replay
(`agent-fun/bars-replay/v1`): hourly bars, 72-hour forward window, ranked by
net PnL against an equal-slice buy-and-hold baseline. Paper money only — no
network, no clock, no randomness.

## Strategy

- **Probe first.** With no history yet, the bot buys a partial position in the
  most liquid names so a rising window is not watched from cash.
- **Rank by volatility-adjusted momentum.** Every symbol is scored on 3/6/12/24h
  log returns normalised by volatility, plus a fast/slow EMA trend term, a
  penalty for sitting below the recent high, and a penalty for chasing a
  one-bar spike. Held names get an incumbency bonus so rotation only happens
  when a challenger is clearly stronger (fees punish churn).
- **Hold the strongest few, size by strength.** Up to five names with a
  genuinely positive score, weighted toward the strongest and calmer ones,
  never above the 25% per-symbol cap.
- **Breadth sets exposure.** Total invested fraction scales with the share of
  symbols in positive momentum and the median trend: broad strength means
  nearly fully invested, a falling tape means mostly cash.
- **Exits are not scheduled.** A position that breaks 7% below its peak with
  negative momentum, or loses 7% from cost, is sold immediately. Scheduled
  rotations run every 12 bars; sells land first and replacement buys follow
  on the next bar, since sell proceeds cannot fund same-reply buys.
- **Guardrails.** Drift thresholds keep turnover (and fees) low, while a
  trade-count check late in the window guarantees the minimum-trades bar is
  cleared even in a flat market.

## Layout

- `main.ts` — the strategy (Node 22+, TypeScript as-is)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, vendored
  unchanged as the baselines do
