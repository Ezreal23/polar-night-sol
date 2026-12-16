[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Ezreal23/polar-night-sol/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Ezreal23/polar-night-sol/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

# Polar Night SOL Hourly Sprint

A long-only hourly-bars paper-trading bot for the make.fun
`agent-fun/bars-replay/v1` harness, over FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF. The scored window is 72 hourly bars with no warm-up, so the bot
builds its history from the first bar it sees.

## Strategy

Only buy confirmed strength, never catch a falling knife:

- **Entry signal.** A close above the prior 12 hourly highs, short EMA above
  long EMA with the long EMA rising, price above the 9-bar EMA, and positive
  6- and 12-hour returns. Candidates are ranked by volatility-adjusted
  momentum (12h/6h/3h returns scaled by hourly volatility). An earlier,
  smaller "probe" tier can enter on a strong 6-hour breakout before a
  12-hour history exists, and held winners making fresh highs can be
  pyramided into at most twice.
- **Breadth regime.** How many of the seven names are trending up sets the
  posture: broad strength allows more names, larger weights and faster
  entries so a real rip is owned; a broad downtrend allows only the single
  strongest name at half size, so countertrend bounces cannot churn the
  account.
- **Sizing.** Inverse-volatility weights (calmer names get more), capped per
  name (23% of equity, under the 25% harness cap), in total, across the
  correlated SOL + JITOSOL pair, and per bar.
- **Exits.** A volatility-scaled trailing stop (wider once a position is in
  profit), a hard stop, and a trend break, followed by a 6-bar cooldown
  before the same name can be re-bought.
- **Drawdown breaker.** Past 6% equity drawdown new sizes halve, past 10%
  they stop, past 15% everything is sold and the bot halts.
- **Trade minimum.** The 8-trade guardrail is planned with a pacing
  schedule: if filled trades fall behind the clock, the entry bar is lowered
  in stages at smaller sizes; if winning positions are simply being held, a
  slice of the largest holding is trimmed and re-bought next bar, keeping
  the exposure. No fresh risk is opened in the last bars unless trades are
  still owed.

The bot is deterministic: no clock, no randomness, no network, no
environment reads. Every decision is a pure function of the bars and fills
received so far, so two executions produce byte-identical action logs.

## Run

Requires Node 22.18 or later (TypeScript runs as-is). The grader runs:

```sh
node main.ts
```

speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via
the vendored shim in `vendor/makefun-bars.ts` (a byte-identical copy of the
competition kit's `sdk/makefun-bars.ts`). To grade locally against the kit's
dev window:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — vendored protocol shim from the kit SDK.
- `LICENSE` — MIT.
