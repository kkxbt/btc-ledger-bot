// BTC Ledger bot: patient trend rotation across ETH, SOL and RAY against BTC.
//
// Idea: BTC itself is the safe haven (equity in BTC never falls while sitting in
// BTC), so the bot only holds an alt while its BTC-quoted trend is confirmed up,
// and otherwise sits in BTC. Entries need a fast/slow EMA uptrend plus a
// confirmed multi-candle momentum; exits use a trend break, a trailing stop, or
// an equity drawdown guard that dumps everything back to BTC. Few trades, low
// fees, shallow drawdowns: the score is final BTC x (1 - worst drawdown).
//
// Protocol: agent-fun/btc-ledger/v1. One JSON line in per candle, one JSON
// decision line out, read until stdin ends, then exit. Deterministic: no
// network, no clock, no randomness. Node 22 runs this file as it is.
//
// Tuning knobs (env overrides exist only for local tuning; the defaults below
// are what ships):
//   BOT_FAST, BOT_SLOW      EMA lengths in candles (15 min each)
//   BOT_MOM_N, BOT_MOM_ENTRY momentum lookback and entry threshold (fraction)
//   BOT_MOM_EXIT            sharp-reversal exit threshold (fraction)
//   BOT_TRAIL               trailing stop below the peak close since entry
//   BOT_BUY_PCT             buy size, percent of total holdings
//   BOT_MAX_POS             max concurrent alt positions
//   BOT_COOLDOWN            candles to wait before re-entering an asset
//   BOT_DD_GUARD            equity drawdown that exits everything to BTC
//   BOT_GUARD_PAUSE         candles to pause new buys after the guard fires

const STEP_MS = 15 * 60_000;
const FEE = 0.997;
const HOLD = { action: 'hold' } as const;

const P = {
  fast: numEnv('BOT_FAST', 12),
  slow: numEnv('BOT_SLOW', 48),
  momN: numEnv('BOT_MOM_N', 48),
  momEntry: floatEnv('BOT_MOM_ENTRY', 0.04),
  sigmaK: floatEnv('BOT_SIGMA_K', 1.5),
  momExit: floatEnv('BOT_MOM_EXIT', -0.03),
  trail: floatEnv('BOT_TRAIL', 0.05),
  buyPct: numEnv('BOT_BUY_PCT', 40),
  maxPos: numEnv('BOT_MAX_POS', 2),
  cooldown: numEnv('BOT_COOLDOWN', 12),
  ddGuard: floatEnv('BOT_DD_GUARD', 0.02),
  guardPause: numEnv('BOT_GUARD_PAUSE', 24),
  stopBuyStep: numEnv('BOT_STOP_BUY_STEP', 280),
};

function numEnv(name: string, dflt: number): number {
  const v = process.env[name];
  if (v === undefined) return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}
function floatEnv(name: string, dflt: number): number {
  return numEnv(name, dflt);
}

interface AssetState {
  closes: number[];
  emaF: number | null;
  emaS: number | null;
  qty: number; // 1e-12 units held (bot's own ledger estimate)
  pending: { side: 'buy' | 'sell'; amount: number; t: number } | null;
  entryClose: number;
  peakClose: number;
  lastExitStep: number;
  latestClose: number;
}

const ASSETS = ['ETH', 'SOL', 'RAY'];
const state = new Map<string, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    closes: [], emaF: null, emaS: null, qty: 0, pending: null,
    entryClose: 0, peakClose: 0, lastExitStep: -1e9, latestClose: 0,
  });
}

let btc = 1e12; // pBTC balance, bot's own ledger estimate
let equityPeak = 1e12;
let guardUntilStep = -1;
let t0: number | null = null;

function equity(): number {
  let e = btc;
  for (const s of state.values()) if (s.qty > 0) e += (s.qty * s.latestClose) / 1e12;
  return e;
}

function pendingBuySpend(): number {
  let s = 0;
  for (const st of state.values()) if (st.pending?.side === 'buy') s += st.pending.amount;
  return s;
}

function openPositions(): number {
  let n = 0;
  for (const st of state.values()) if (st.qty > 0 || st.pending?.side === 'buy') n++;
  return n;
}

function emaUpdate(prev: number | null, close: number, n: number): number {
  if (prev === null) return close;
  const k = 2 / (n + 1);
  return close * k + prev * (1 - k);
}

/** Std of the last 48 single-candle simple returns; null before 49 closes. */
function candleSigma(closes: number[]): number | null {
  const n = 48;
  if (closes.length <= n) return null;
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    const prev = closes[i - 1];
    if (prev <= 0) return null;
    rets.push(closes[i] / prev - 1);
  }
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' || !ASSETS.includes(asset) ||
    !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)
  ) return HOLD;

  const st = state.get(asset)!;
  const tt = t as number;
  const o = Number(open);
  const k = Number(close);
  if (t0 === null) t0 = tt;
  const step = Math.round((tt - t0) / STEP_MS);

  // The order decided on this asset's previous line filled at this candle's
  // open when this is the very next step; a later line means it was rejected.
  if (st.pending !== null) {
    if (tt === st.pending.t + STEP_MS) {
      if (st.pending.side === 'buy') {
        const spend = st.pending.amount;
        const q = Math.floor((Math.floor(spend * FEE) * 1e12) / o);
        if (q > 0) {
          btc -= spend;
          st.qty += q;
          st.entryClose = o;
          st.peakClose = o;
        }
      } else {
        const q = st.pending.amount;
        const gross = (q * o) / 1e12;
        const proceeds = Math.floor(gross * FEE);
        btc += proceeds;
        st.qty -= q;
        if (st.qty < 0) st.qty = 0;
      }
    }
    st.pending = null;
  }

  st.latestClose = k;
  st.closes.push(k);
  st.emaF = emaUpdate(st.emaF, k, P.fast);
  st.emaS = emaUpdate(st.emaS, k, P.slow);
  if (st.qty > 0 && k > st.peakClose) st.peakClose = k;

  const e = equity();
  if (e > equityPeak) equityPeak = e;
  const inGuard = step < guardUntilStep;
  const ddBreached = e < equityPeak * (1 - P.ddGuard);

  const closes = st.closes;
  const mom = (n: number): number | null => {
    if (closes.length <= n) return null;
    const prev = closes[closes.length - 1 - n];
    return prev > 0 ? k / prev - 1 : null;
  };
  const momN = mom(P.momN);
  const mom24 = mom(24);
  const mom12 = mom(12);

  // Drawdown guard: dump everything to BTC and pause new buys. The peak is
  // reset to current equity so the guard cannot lock the bot out forever:
  // it fires again only on a fresh drawdown from the new peak.
  if (ddBreached) {
    guardUntilStep = step + P.guardPause;
    equityPeak = e;
    if (st.qty > 0) {
      st.pending = { side: 'sell', amount: st.qty, t: tt };
      st.lastExitStep = step;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  if (st.qty > 0) {
    const trendBroken = st.emaS !== null && k < st.emaS;
    const trailHit = st.peakClose > 0 && k < st.peakClose * (1 - P.trail);
    const sharpReversal = mom12 !== null && mom12 < P.momExit;
    if (trendBroken || trailHit || sharpReversal) {
      st.pending = { side: 'sell', amount: st.qty, t: tt };
      st.lastExitStep = step;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Not holding: consider an entry.
  if (inGuard) return HOLD;
  if (step < P.slow) return HOLD; // warm-up: EMAs not meaningful yet
  if (step >= P.stopBuyStep) return HOLD;
  if (step - st.lastExitStep < P.cooldown) return HOLD;
  if (openPositions() >= P.maxPos) return HOLD;
  if (st.emaF === null || st.emaS === null) return HOLD;
  if (!(st.emaF > st.emaS && k > st.emaF)) return HOLD;
  // Volatility-normalised entry: the 48-candle move must beat both a floor
  // and 1.5x the move noise would produce by chance (sigma * sqrt(48)).
  // In chop the move never clears it; in a real trend it does, asset by asset.
  const sigma = candleSigma(st.closes);
  const threshold = sigma === null ? Infinity : Math.max(P.momEntry, P.sigmaK * sigma * Math.sqrt(P.momN));
  if (momN === null || momN <= threshold) return HOLD;
  if (mom24 === null || mom24 <= 0) return HOLD; // short horizon must agree

  const spend = Math.floor((e * P.buyPct) / 100);
  if (spend > btc - pendingBuySpend()) return HOLD;
  st.pending = { side: 'buy', amount: spend, t: tt };
  return { action: 'buy', pct: P.buyPct };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
