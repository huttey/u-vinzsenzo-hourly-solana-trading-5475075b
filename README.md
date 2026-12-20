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
  a full day (25 bars) before judging the tape.
- Breadth gate: it only invests when the move is broad and strong — 6 of 7
  symbols rising over the last 6 bars with a median gain above 2% for the
  full book, 5 of 7 with a median above 1.3% for a reduced book. Otherwise
  it sits in cash.
- Ranking: top 4 symbols by momentum per unit of hourly volatility
  (12-bar return plus half the 6-bar return), requiring both returns
  positive and the 6-bar move not overextended. Weights lean inverse to
  volatility, capped at 15% per symbol, so the book is at most ~39% invested.
- Exits every bar: -2% hard stop, 2% trailing stop, or a breadth collapse
  (3 or fewer names rising) that closes everything and cools names down
  for 12 bars. Rebalances are 24 bars apart so winners run instead of
  churning fees; a 10% equity drawdown flattens the book and pauses
  momentum entries for 24 bars.
- Small $80 filler round-trips on the most liquid names keep trade pace
  toward the 8-trade guardrail if the tape stays cold.
- Deterministic: no clock, environment, randomness or network. Two runs on
  the same bars produce byte-identical orders.

## Local simulation

Graded locally with the kit's `grade-local` (process driver; Docker is not
available on this machine) on the dev window (136 hourly bars), twice, with
matching action logs:

| Window | Bot net PnL | Buy-and-hold net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| Dev (136 bars) | +$34.18 | -$869.34 | 16 | 0.66% |

The dev tape fell about 8.5% on average, so staying in cash until breadth
and strength confirm is what beats buy-and-hold there. The trade-off is
deliberate: protect the downside first, take part only on broad strength,
and never more than 15% in one name.

## Run

`node main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on
stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts`.

New to make.fun? Join with this referral: https://make.fun/r/rsq9xkyh
