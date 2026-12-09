# BTC Ledger — Strategy

## The idea in one paragraph

BTC itself is the safe haven: equity is measured in BTC, so sitting in BTC
never loses value and never adds drawdown. The bot therefore only holds an
altcoin (ETH, SOL or RAY) while its BTC-quoted trend is confirmed strong, and
otherwise sits in BTC. Entries demand a statistically significant move;
exits are slow (trend break or a wide trailing stop) so a real trend is ridden
to the end; an equity drawdown guard dumps everything back to BTC if the
account gives back too much. The result is very few trades, low fees and a
shallow worst drawdown. Score = final BTC x (1 - worst drawdown), so
drawdown matters as much as the final balance.

## Signals (per asset, from its BTC-quoted 15-minute closes only)

- **Trend:** EMA(12) above EMA(48), and the latest close above EMA(12).
- **Momentum entry:** the 48-candle (12-hour) return must clear
  `max(4%, 1.5 x trailing-48-candle volatility x sqrt(48))`. The volatility
  term is the standard deviation of the last 48 single-candle returns, so
  the bar rises automatically in a noisy market and the 4% floor keeps
  sideways chop out even when volatility dips. The 24-candle return must
  also be positive, so the short horizon agrees with the long one.
- **No entry** during the first 48 candles (indicators warming up), after
  step 280 (nothing can fill on the last steps), within 12 candles of an
  exit from the same asset, while the drawdown guard is pausing buys, or
  while 2 positions are already open.

## Sizing

- Each entry buys **40% of total holdings**. At most **2 concurrent
  positions**, so at most ~80% of equity is ever in altcoins.
- A buy is skipped if the BTC balance (net of buys still waiting to fill)
  cannot cover it.

## Exits (sell 100% of the position)

- **Trend break:** close falls below EMA(48).
- **Trailing stop:** close falls 5% below the highest close since entry.
- **Sharp reversal:** the 12-candle return falls below -3%.
- **Drawdown guard:** if tracked equity falls more than 2% below its peak,
  every position is sold and no new buys are taken for 24 candles. The
  peak is then reset to current equity, so the guard fires again only on a
  fresh drawdown instead of locking the bot out forever.

## Bookkeeping

The bot receives no balance information — only candle lines — so it keeps
its own ledger: BTC balance, quantities held, and orders waiting to fill
(an order fills at the next candle's open, exactly as the rules state).
Equity for the guard is balance plus positions at their latest closes.
All arithmetic is deterministic: no network, no wall clock, no randomness,
so the two grading runs always agree.

## What it does not do

- No leverage, no shorting, no martingale or averaging down.
- No fitting to the practice window beyond choosing robust thresholds: the
  entry bar is volatility-normalised, the exits are wide, and the trade
  count is tiny (4 trades on the practice window). The final window is
  unseen data; the bot is built to preserve capital first (score 1.0 by
  sitting in BTC) and only risk capital on a confirmed trend.

## Practice-window result (kit grade-local, dev window 2026-12-01–04)

- Score **1.0122 BTC**, final **1.0295 BTC**, worst drawdown **1.68%**,
  4 trades, 0.0073 BTC fees.
- First half (choppy, ratios flat): score 1.0000, 0 trades — stayed in BTC.
- Second half (rally, ratios +8–9%): score 1.0217 — caught the trend.
- Time-reversed window (rally first, then chop/fall): score 1.0000,
  0 trades — capital preserved.
