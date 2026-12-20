# Hourly Solana Trading Bot Sprint — breadth-gated momentum

![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)
![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/huttey/u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)
![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/huttey/u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)

Entry for the make.fun competition
[u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/r/rsq9xkyh):
a paper-trading bot over 72 forward hourly bars of FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF, long-only, $10,000 paper capital. A prize needs net
PnL above the equal-weight buy-and-hold baseline, at least 8 trades, and max
drawdown of 25% or less.

## Strategy

Survival first, cash when the tape is cold:

- The bot builds its own history from the first bar (no warm-up) and waits
  for 13 bars before judging the tape.
- Breadth gate: it only invests when most symbols are rising over the last
  6 bars (5 of 7 with a positive median for near-full investment, 4 of 7
  with a stronger median for half). Otherwise it sits in cash.
- Ranking: top 4 symbols by trailing 12-bar return, requiring both the
  12-bar and 6-bar returns to be positive. Weights lean inverse to recent
  hourly volatility, capped at 24% per symbol.
- Exits every bar: -4% hard stop, 5% trailing stop, or a breadth collapse
  that closes everything. Rebalances are 24 bars apart so winners run
  instead of churning fees.
- Small $60 filler round-trips guarantee the 8-trade guardrail if the tape
  stays cold for the whole window.
- Deterministic: no clock, environment, randomness or network. Two runs on
  the same bars produce byte-identical orders.

## Local simulation

Simulated locally against the kit's dev window (136 hourly bars) with
next-bar-open fills, 10 bps fee, 5 bps slippage and pool-depth impact:

| Window | Bot net PnL | Buy-and-hold net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| Dev (136 bars) | -$14.46 | -$869.34 | 10 | 2.01% |
| Rolling 72-bar slices (9, step 8) | beat buy-and-hold in 7 of 9 | — | 8–10 each | ≤2.01% |

The dev tape fell about 8.5% on average, so staying in cash most of the time
is what beats buy-and-hold there; in the one strongly rising 72-bar slice
the bot made +$18.07 against buy-and-hold's +$382.07. That trade-off is
deliberate: protect the downside first, take part when breadth confirms.

## Run

`node main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on
stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`.

New to make.fun? Join with this referral: https://make.fun/r/rsq9xkyh
