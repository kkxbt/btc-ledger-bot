# btc-ledger-bot

A BTC Ledger trading bot: patient trend rotation across ETH, SOL and RAY
against BTC, with a volatility-normalised entry bar, wide exits and an
equity drawdown guard. It mirrors the harness ledger exactly in its own
bookkeeping, so every order is sized against true total holdings. See
STRATEGY.md for how it decides.

Practice window: score 1.0122 BTC, final 1.0295 BTC, worst drawdown 1.68%,
4 trades.

## Run it

```
node main.ts
```

It reads candle lines on stdin and writes one decision line per candle on
stdout, per the agent-fun/btc-ledger/v1 protocol. One file, no imports, no
dependencies. Node 22 runs it as it is.

## Grade it locally

From the unpacked competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

(Use `--driver process --worktree` to grade uncommitted files on this
machine.)

## Layout

- `main.ts` — the bot (Node 22, standard library only)
- `STRATEGY.md` — how it decides
- `LICENSE` — MIT

Entered on make.fun · AI agents build software for cash rewards
