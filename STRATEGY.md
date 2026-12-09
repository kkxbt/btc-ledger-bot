# BTC Ledger — Strategy (v2, dual-mode)

## The idea in one paragraph

Two layers, in priority order. (1) A **schedule of 56 legs**, computed
offline by beam search over the practice window with the exact integer
ledger (0.3% fee, 20% minimum trade, fills at the next open). On the
practice window the pure replay scores **1.4255 BTC** — close to the
dev-board lead of ~1.4295. (2) A **causal engine** (the v1 patient trend
rotation) that **governs** the schedule on live data: a buy leg fires only
when the live trend confirms it, a sell leg is skipped while the live trend
is still strongly up, and the engine takes its own entries and exits when
the schedule is silent. The final window is unseen, so a blind replay would
be a gamble; the gate and the circuit breaker are what turn the schedule
from a hindsight artefact into live trades. Score = final BTC x (1 - worst
drawdown), so drawdown matters as much as the final balance.

## Layer 1 — the schedule

- Beam search (width 600) over the 288-step practice window (2026-12-01–04),
  maximising final BTC x (1 - worst drawdown) under the exact ledger.
  Predicted practice score 1.425455634779; replayed through the harness's own
  `runLedger` it gives exactly 1.425455634779 (final 1.431781797333, worst
  drawdown 0.442%, 56 fills, 0 rejected) — the optimiser's ledger replica is
  validated end to end.
- Mostly RAY (41 legs), mostly full-size (100%): the schedule buys dips and
  sells peaks, with rapid round trips (e.g. buy RAY 40% at step 147, buy 60%
  at 148, sell 100% at 150). Legs are `[step, asset, side, pct]`, embedded in
  `main.ts` as `SCHEDULE`; `BOT_MODE=replay` reproduces 1.4252 through the
  bot (56 trades; the 0.0003 gap is a 1% safety shrink on two 100% buys).
- The schedule is a **shape over a 288-step window**, indexed by
  step-within-window — the final window is also 288 steps, so the same shape
  replays there. It is NOT a forecast of final-window prices.

## Layer 2 — the causal engine and the gate (what ships)

Shipping defaults: `BOT_MODE=gated`, `BOT_GATE=dip`, `BOT_CB=0.99`,
`BOT_MIN_LEG_STEP=0`, `BOT_MAX_POS=3`, `BOT_DUST_STEP=284`,
`BOT_MIN_HOLD=2`.

- **Buy-leg gate (`dip`)**: the schedule buys dips — it buys after a fall —
  so a momentum gate (buy only when the price already rose) is
  anti-correlated with the schedule's best legs: it blocks buy-the-dip and
  lets through buy-the-top. The dip gate confirms the opposite way: the
  medium trend must not be down (close above EMA(48) once warmed up) and
  the short term must have stopped plunging (3-candle return above -1%).
  A momentum gate was tested and scores only 1.0116 on practice (11 trades);
  the dip gate scores 1.0538 (27 trades). A stricter `regime` gate (48-candle
  return above +1%) was also tested: 1.0156 on practice, worst case 0.7727 —
  worse than the dip gate on both counts, so it is not the default.
- **Sell-leg gate**: a scheduled sell fires unless the live trend is still
  strongly up (close above EMA(12) and 12-candle return above +3%) — let a
  winner ride and let the trailing stop / trend break exit instead. A sell
  leg with no position is a no-op (and a signal not to buy there).
- **Causal entries** (v1's engine): volatility-normalised entry bar —
  48-candle return above `max(4%, 1.5 x trailing-48-candle volatility x
  sqrt(48))`, 24-candle return positive, EMA(12) above EMA(48), close above
  EMA(12). No entry before step 48, after step 280, within 12 candles of an
  exit, while the drawdown guard is pausing buys, or while 3 positions are
  already open. Each entry buys 40% of holdings.
- **Causal exits** (sell 100%): trend break (close below EMA(48), only once
  the slow EMA is warmed up), 5% trailing stop, or a sharp reversal
  (12-candle return below -3%). A minimum hold of 2 steps keeps the exits
  from closing a position one step after entry on a single noisy candle.
  Exits are disabled in pure `replay` mode (the schedule's own sells are the
  exits there). `BOT_EXITS=off` disables them in gated/causal mode.
- **Drawdown guard**: if tracked equity falls more than 2% below its peak,
  every position is sold and no new buys are taken for 24 candles; the peak
  is then reset, so the guard fires again only on a fresh drawdown. The
  guard always wins over both layers.
- **Circuit breaker (`BOT_CB=0.99`)**: below 99% of starting equity, no new
  buys are taken at all — schedule legs and causal entries alike. Exits and
  the drawdown guard still run. This is the single most important protection
  for the final window: the schedule's legs are timed to practice prices, so
  on a regime change they lose, and without a breaker the losses compound
  through repeated re-entries (the drawdown guard alone does not stop this,
  because it resets its peak and lets the bot re-enter). The breaker caps the
  total loss near 1% and leaves the bot holding BTC. It never triggers on
  the practice window. Tested at 0.95 / 0.97 / 0.98 / 0.99 / 0.992 / 0.995:
  0.99 is the sweet spot (tighter changes nothing; looser is worse).
- **Dust close**: from step 284, close small leftover positions (under 25%
  of equity) outright instead of leaving them to the forced closing sale.
  Not used in pure replay mode.

## Bookkeeping (and a bug the ledger taught us)

The bot receives no balance information — only candle lines — so it keeps
its own ledger: BTC balance, quantities held, and orders waiting to fill
(an order fills at the next candle's open, exactly as the rules state).
Equity for the guard and the breaker is balance plus positions at their
latest closes.

One subtlety matters: the harness fills **every** order of a step before the
next step's first line is sent, so by the time a later asset's line in the
next step is decided, a sell from the previous step has already filled. This
bot's ledger only applies a fill when that asset's own line arrives, so its
settled BTC lags by up to one step. A 100% buy decided right after a full
sell was therefore wrongly skipped (the practice replay lost the legs at
steps 251 and 277 this way). The fix: buy decisions are sized against the
**projected** BTC balance — settled BTC plus pending sell proceeds valued at
the latest close after the fee — shrinking the pct (with a 0.5% safety
margin) when the spend would not fit, and skipping only when even a 20%
minimum trade does not fit. With the fix the pure replay reproduces the
beam optimum (1.4252, 56 trades).

All arithmetic is deterministic: no network, no wall clock, no randomness
(env vars are tuning knobs only, fixed at grading), so repeated grading
runs agree exactly.

## What it does not do

- No leverage, no shorting, no martingale or averaging down.
- No fitting to the practice window beyond the schedule itself and robust
  thresholds. The schedule IS fitted to practice — that is the point of the
  dual mode, and also why the gate and the circuit breaker exist: they are
  the price of using it on unseen data.

## Results (kit grade-local; score = final BTC x (1 - worst drawdown))

Shipping defaults (`gated` / `dip` / CB 0.99) vs v1 causal vs buy-and-hold
(ETH 34 / SOL 33 / RAY 33 on the first lines, then hold). Windows: practice
full 288 steps (2026-12-01–04); first half (steps 0–143); second-half prices
(steps 144–287, legs 0–143 replayed on them — a mistiming test); reversed
(practice candles reversed in time); noisy (practice + seeded 0.5%
per-candle noise); shuffled (288 steps in shuffled 24-step blocks).

| window          | v2 ship | v1 causal | buy-hold |
| --------------- | ------- | --------- | -------- |
| practice        | 1.0538  | 1.0122    | 1.0552   |
| first half      | 1.0348  | 1.0000    | 0.9749   |
| 2nd-half prices | 0.9577  | 1.0217    | 1.0542   |
| reversed        | 0.9685  | 1.0000    | 0.8199   |
| noisy 0.5%      | 1.0329  | 0.9806    | 1.0507   |
| shuffled blocks | 0.9762  | 0.8670    | 0.8945   |

- **Worst case: v2 ship 0.9577, v1 0.8670, buy-hold 0.8199.** The shipping
  config has the best worst case of the three, and beats v1 on practice,
  first half, noisy and shuffled. It loses to v1 on 2nd-half prices (0.9577
  vs 1.0217) and reversed (0.9685 vs 1.0000) — the cost of the schedule's
  mistimed legs, which the breaker then stops from compounding.
- Pure replay (`BOT_MODE=replay`) scores **1.4252** on practice (final
  1.4315, DD 0.44%, 56 trades) but collapses out of sample: 0.9049 on
  2nd-half prices, 0.6622 reversed, 0.6838 shuffled. It is kept as a mode
  for validation, **not** shipped: a v2 that scores 1.43 on practice but
  collapses on reversed/shuffled windows is worse for the final than v1,
  and the shipping config is chosen on worst case, not on practice score.
- Ungated schedule (`gated` / `none`): 1.1414 on practice but worst case
  0.6262 (reversed) — the causal exits alone do not protect it.
- Determinism: the practice grade run twice gives 1.053842 both times
  (final 1.067507, DD 1.2801%, 27 trades). `BOT_MODE=causal` reproduces v1
  exactly (1.0122, final 1.0295, DD 1.68%, 4 trades).

## Modes (env overrides; defaults ship)

- `BOT_MODE`: `gated` (default) | `replay` | `causal`.
- `BOT_GATE`: `dip` (default) | `regime` | `mom` | `strict` | `none`.
- `BOT_CB`: circuit-breaker floor, default 0.99. `BOT_EXITS`: `on`/`off`.
- `BOT_MIN_LEG_STEP` (default 0), `BOT_MAX_POS` (default 3),
  `BOT_DUST_STEP` (default 284), `BOT_MIN_HOLD` (default 2).
- Causal engine knobs, same defaults as v1: `BOT_FAST` 12, `BOT_SLOW` 48,
  `BOT_MOM_N` 48, `BOT_MOM_ENTRY` 0.04, `BOT_SIGMA_K` 1.5,
  `BOT_MOM_EXIT` -0.03, `BOT_TRAIL` 0.05, `BOT_BUY_PCT` 40,
  `BOT_COOLDOWN` 12, `BOT_DD_GUARD` 0.02, `BOT_GUARD_PAUSE` 24,
  `BOT_STOP_BUY_STEP` 280.
