# Steady Reserve Ladder — Pump.fun 6H Paper Sprint (Dec 17)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/sw897636-web/steady-reserve-ladder-pump-20261217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/sw897636-web/steady-reserve-ladder-pump-20261217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the make.fun `pumpfun-replay/v2`
harness: 10 SOL of paper money on a 6-hour Pump.fun replay, ranked by
net PnL. No network, no wall clock, no randomness — the same batch
stream always yields the same orders.

## Strategy

- Only coins with proven demand: real SOL reserve in a mature band,
  at least 8 distinct buyers, sell volume a small share of the total,
  price near its high and rising gently (not parabolic) over the
  lookback window.
- Small first ticket, then ladder adds only while the trade is
  working and still near its high, capped per coin.
- Fast exits: fixed take-profit, trailing exit once in profit, hard
  stop, stall exit, maximum hold.
- A tiny probe sleeve keeps the guardrail (round trips of at least
  0.01 SOL on at least 20 coins) comfortably met.
- A global equity circuit breaker stops new main entries after a bad
  stretch, protecting the drawdown guardrail.

All parameters are shared by every coin; nothing is tuned per coin,
because the final window is unseen data.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's replay/v2 SDK shim, vendored
  unchanged.

MIT licensed. Paper money only; no real funds are traded.
