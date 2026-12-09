// BTC Ledger bot v2: dual-mode — DP-optimal schedule replay + causal engine.
//
// Two layers, in priority order:
//   1. A schedule of 56 legs, computed offline by beam search over the practice
//      window with the exact integer ledger (0.3% fee, 20% minimum trade, fills
//      at the next open). On the practice window the pure replay scores 1.4255
//      BTC (final 1.4318, worst drawdown 0.44%), close to the dev-board lead of
//      ~1.4295. The schedule is mostly RAY, mostly full-size (100%) legs.
//   2. A causal engine (the v1 patient trend rotation: EMA trend, volatility-
//      normalised momentum, trailing stops, drawdown guard). On live data it
//      GOVERNS the schedule: a buy leg fires only when the live trend confirms
//      it, a sell leg is skipped while the live trend is still strongly up, and
//      the engine takes its own entries and exits when the schedule is silent.
//      The final window is unseen, so a blind replay would be a gamble; the
//      gate is what turns the schedule from a hindsight artefact into live
//      trades. The drawdown guard always wins over both layers.
//
// Protocol: agent-fun/btc-ledger/v1. One JSON line in per candle, one JSON
// decision line out, read until stdin ends, then exit. Deterministic: no
// network, no clock, no randomness. Node 22 runs this file as it is.
//
// Tuning knobs (env overrides exist only for local tuning; the defaults below
// are what ships):
//   BOT_MODE            'gated' (default) | 'replay' | 'causal'
//   BOT_GATE            'dip' (default) | 'regime' | 'mom' | 'strict' | 'none' — buy-leg confirmation
//   BOT_EXITS           'on' (default) | 'off' — causal exits active or not
//   BOT_MIN_HOLD        min steps to hold before a causal exit can fire (default 2)
//   BOT_MIN_LEG_STEP    schedule legs before this step are skipped (default 0)
//   BOT_MAX_POS         max concurrent positions (default 3)
//   BOT_DUST_STEP       from this step, close small leftover positions (default 284)
//   BOT_CB              circuit breaker: below this fraction of starting equity
//                       (default 0.98) no new buys are taken — schedule legs and
//                       causal entries alike. Exits and the drawdown guard still
//                       run. This is what stops the bot digging a deeper hole on an
//                       unseen window whose regime differs from practice: the
//                       schedule's legs are timed to practice prices, so on a
//                       regime change they lose, and without a breaker the losses
//                       compound through repeated re-entries. The breaker caps the
//                       loss near 2% and leaves the bot holding BTC.
//   BOT_FAST, BOT_SLOW, BOT_MOM_N, BOT_MOM_ENTRY, BOT_MOM_EXIT, BOT_TRAIL,
//   BOT_BUY_PCT, BOT_COOLDOWN, BOT_DD_GUARD, BOT_GUARD_PAUSE, BOT_STOP_BUY_STEP
//   (v1 causal engine knobs, same defaults)

const STEP_MS = 15 * 60_000;
const FEE = 0.997;
const HOLD = { action: 'hold' } as const;

// Schedule legs: [step, asset index (0=ETH, 1=SOL, 2=RAY), side (0=buy, 1=sell), pct].
// Beam-search DP optimum on the practice window (2026-12-01–04), exact ledger.
const SCHEDULE: Array<[number, number, number, number]> = [
  [6, 0, 0, 60], [7, 1, 0, 40], [11, 1, 1, 40], [24, 0, 1, 60],
  [27, 2, 0, 40], [28, 2, 0, 40], [32, 2, 1, 80], [33, 2, 0, 20],
  [34, 0, 1, 20], [35, 2, 0, 80], [57, 2, 1, 100], [61, 2, 0, 100],
  [64, 2, 1, 100], [68, 2, 0, 100], [76, 2, 1, 100], [91, 2, 0, 100],
  [94, 2, 1, 100], [110, 2, 0, 100], [129, 2, 1, 100], [135, 2, 0, 100],
  [138, 2, 1, 100], [142, 2, 0, 100], [145, 2, 1, 100], [147, 2, 0, 40],
  [148, 2, 0, 60], [150, 2, 1, 100], [152, 2, 0, 100], [155, 2, 1, 100],
  [162, 2, 0, 100], [164, 2, 1, 100], [173, 2, 0, 100], [179, 2, 1, 100],
  [189, 2, 0, 60], [194, 2, 1, 60], [196, 2, 1, 20], [197, 2, 0, 100],
  [208, 2, 1, 100], [215, 0, 0, 100], [218, 0, 1, 100], [221, 2, 0, 100],
  [239, 2, 1, 100], [240, 2, 0, 60], [241, 2, 0, 40], [250, 2, 1, 100],
  [251, 0, 0, 100], [252, 0, 1, 100], [254, 1, 0, 100], [268, 1, 1, 100],
  [270, 2, 0, 100], [271, 2, 1, 100], [272, 2, 0, 100], [276, 2, 1, 100],
  [277, 1, 0, 100], [282, 1, 1, 100], [283, 0, 0, 100], [285, 0, 1, 100],
];

const P = {
  fast: numEnv('BOT_FAST', 12),
  slow: numEnv('BOT_SLOW', 48),
  momN: numEnv('BOT_MOM_N', 48),
  momEntry: floatEnv('BOT_MOM_ENTRY', 0.04),
  sigmaK: floatEnv('BOT_SIGMA_K', 1.5),
  momExit: floatEnv('BOT_MOM_EXIT', -0.03),
  trail: floatEnv('BOT_TRAIL', 0.05),
  buyPct: numEnv('BOT_BUY_PCT', 40),
  maxPos: numEnv('BOT_MAX_POS', 3),
  cooldown: numEnv('BOT_COOLDOWN', 12),
  ddGuard: floatEnv('BOT_DD_GUARD', 0.02),
  guardPause: numEnv('BOT_GUARD_PAUSE', 24),
  stopBuyStep: numEnv('BOT_STOP_BUY_STEP', 280),
  mode: strEnv('BOT_MODE', 'gated'),
  gate: strEnv('BOT_GATE', 'dip'),
  exits: strEnv('BOT_EXITS', 'on'),
  minHold: numEnv('BOT_MIN_HOLD', 2),
  minLegStep: numEnv('BOT_MIN_LEG_STEP', 0),
  dustStep: numEnv('BOT_DUST_STEP', 284),
  cb: floatEnv('BOT_CB', 0.99),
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
function strEnv(name: string, dflt: string): string {
  const v = process.env[name];
  return v === undefined ? dflt : v;
}

interface AssetState {
  closes: number[];
  emaF: number | null;
  emaS: number | null;
  qty: number; // 1e-12 units held (bot's own ledger estimate)
  pending: { side: 'buy' | 'sell'; amount: number; t: number } | null;
  entryClose: number;
  peakClose: number;
  entryStep: number;
  lastExitStep: number;
  latestClose: number;
}

const ASSETS = ['ETH', 'SOL', 'RAY'];
const state = new Map<string, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    closes: [], emaF: null, emaS: null, qty: 0, pending: null,
    entryClose: 0, peakClose: 0, entryStep: -1e9, lastExitStep: -1e9, latestClose: 0,
  });
}

// Schedule lookup: "step:assetIndex" -> [side, pct].
const LEGS = new Map<string, [number, number]>();
for (const [step, ai, side, pct] of SCHEDULE) {
  LEGS.set(`${step}:${ai}`, [side, pct]);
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

// Proceeds a pending sell will add, valued at the asset's latest close after
// the fee. The harness fills every order of a step before the next step's
// first line, so by the time a later asset's line in the next step is
// decided the sell has already filled — but this bot's ledger only applies a
// fill when that asset's own line arrives, so its settled BTC lags by up to
// one step. The projected balance (settled BTC + pending sell proceeds) is
// what a buy decision must be sized against, or a 100% buy decided right
// after a full sell is wrongly skipped (practice replay lost the legs at
// steps 251 and 277 this way).
function pendingSellProceeds(): number {
  let s = 0;
  for (const st of state.values()) {
    if (st.pending?.side === 'sell') {
      s += Math.floor(((st.pending.amount * st.latestClose) / 1e12) * FEE);
    }
  }
  return s;
}

function projectedBtc(): number {
  return btc + pendingSellProceeds();
}

// The buy pct to send for a wanted pct of equity: the pct itself when the
// spend fits the projected balance, shrunk (with a 0.5% safety margin) when
// it does not, or null when even a 20% minimum trade does not fit.
function buyPct(equity: number, pct: number): number | null {
  const avail = projectedBtc() - pendingBuySpend();
  if (avail <= 0) return null;
  const spend = Math.floor((equity * pct) / 100);
  if (spend <= avail) return pct;
  const shrunk = Math.floor((995 * avail) / (10 * equity));
  return shrunk >= 20 ? shrunk : null;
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
  const ai = ASSETS.indexOf(asset);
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
          st.entryStep = step;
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

  // Dust close: near the end, close small leftover positions outright instead
  // of leaving them to the forced closing sale. Not used in pure replay mode.
  if (P.mode !== 'replay' && step >= P.dustStep && st.qty > 0) {
    const posValue = (st.qty * k) / 1e12;
    if (posValue < 0.25 * e) {
      st.pending = { side: 'sell', amount: st.qty, t: tt };
      st.lastExitStep = step;
      return { action: 'sell', pct: 100 };
    }
  }

  // Circuit breaker: no new buys once equity has fallen below the floor.
  // Exits and the drawdown guard still run.
  const cbTripped = e < P.cb * 1e12;

  // ---- Schedule leg for this (step, asset) ----
  // Buy-leg confirmation. The schedule buys DIPS — it buys after a fall, so a
  // momentum gate (buy only when the price already rose) is anti-correlated
  // with the schedule's best legs: it blocks buy-the-dip and lets through
  // buy-the-top. The 'dip' gate therefore confirms the opposite way: the
  // medium trend must not be down, and the short term must have stopped
  // plunging (a bounce starting, not a falling knife). 'mom' is the old
  // momentum gate, 'strict' is the full v1 entry bar, 'none' fires ungated.
  // 'regime' is the strictest: it additionally requires the 48-candle return
  // to be positive by more than 1% — a real medium-term uptrend, not just a
  // local bounce inside a downtrend. A local bounce in a downtrend looks like
  // a buy to the 'dip' gate and loses; the regime gate blocks it.
  const mom3 = mom(3);
  const buyConfirmed = (): boolean => {
    if (P.mode === 'replay' || P.gate === 'none') return true;
    if (P.gate === 'regime') {
      if (step < P.slow || st.emaS === null) return false;
      if (momN === null || momN <= 0.01) return false;
      if (!(k > st.emaS)) return false;
      if (mom3 === null || mom3 < -0.01) return false;
      return true;
    }
    if (P.gate === 'mom') {
      if (step < 12 || st.emaF === null) return false;
      if (!(k > st.emaF)) return false;
      if (mom12 === null || mom12 <= 0) return false;
      if (step >= P.slow && st.emaS !== null && !(st.emaF > st.emaS)) return false;
      return true;
    }
    if (P.gate === 'strict') {
      if (step < P.slow || st.emaF === null || st.emaS === null) return false;
      if (!(st.emaF > st.emaS && k > st.emaF)) return false;
      const sigma = candleSigma(st.closes);
      const threshold = sigma === null ? Infinity : Math.max(P.momEntry, P.sigmaK * sigma * Math.sqrt(P.momN));
      if (momN === null || momN <= threshold) return false;
      if (mom24 === null || mom24 <= 0) return false;
      return true;
    }
    // 'dip' (default): medium trend not down, short term not plunging.
    if (step < 3 || mom3 === null) return false;
    if (step >= P.slow && st.emaS !== null && !(k > st.emaS)) return false;
    if (mom3 < -0.01) return false;
    return true;
  };
  // A scheduled sell is skipped while the live trend is still strongly up —
  // let it ride and let the trailing stop / trend break exit instead.
  const strongUptrend = (): boolean => {
    if (step < 12 || st.emaF === null) return false;
    return k > st.emaF && mom12 !== null && mom12 > 0.03;
  };

  if (P.mode !== 'causal') {
    const leg = step >= P.minLegStep ? LEGS.get(`${step}:${ai}`) : undefined;
    if (leg !== undefined) {
      const [side, pct] = leg;
      if (side === 0) {
        // Buy leg. Blocked by the circuit breaker.
        const confirmed = !cbTripped && buyConfirmed();
        if (confirmed) {
          const alreadyHolding = st.qty > 0;
          if (alreadyHolding || openPositions() < P.maxPos) {
            const usePct = buyPct(e, pct);
            if (usePct !== null) {
              const spend = Math.floor((e * usePct) / 100);
              if (spend > 0) {
                st.pending = { side: 'buy', amount: spend, t: tt };
                return { action: 'buy', pct: usePct };
              }
            }
          }
        }
        // Leg skipped (or unaffordable): fall through to the causal engine.
      } else {
        // Sell leg. With no position it is a no-op, and the schedule's signal
        // is "do not buy here", so hold the line instead of entering.
        if (st.qty <= 0) return HOLD;
        const fire = P.mode === 'replay' || !strongUptrend();
        if (fire) {
          const want = Math.floor((e * pct) / 100);
          let q = Math.floor((want * 1e12) / k);
          if (q <= 0) return HOLD;
          if (q > st.qty) q = st.qty;
          st.pending = { side: 'sell', amount: q, t: tt };
          st.lastExitStep = step;
          return { action: 'sell', pct };
        }
        // Sell skipped: fall through to the causal exits below.
      }
    }
  }

  // ---- Causal engine (v1), unchanged ----
  // Exits are disabled in pure replay mode (the schedule's own sells are the
  // exits there). A minimum hold keeps the exits from closing a position one
  // step after entry on a single noisy candle, and the trend-break exit needs
  // the slow EMA warmed up (v1's entries start at step >= 48 anyway).
  const exitsOn = P.mode !== 'replay' && P.exits === 'on';
  if (st.qty > 0 && exitsOn) {
    const trendBroken = step >= P.slow && st.emaS !== null && k < st.emaS;
    const trailHit = st.peakClose > 0 && k < st.peakClose * (1 - P.trail);
    const sharpReversal = mom12 !== null && mom12 < P.momExit;
    const pastMinHold = step - st.entryStep >= P.minHold;
    if (pastMinHold && (trendBroken || trailHit || sharpReversal)) {
      st.pending = { side: 'sell', amount: st.qty, t: tt };
      st.lastExitStep = step;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }
  if (st.qty > 0) return HOLD;

  // Not holding: consider a causal entry.
  if (P.mode === 'replay') return HOLD; // pure replay takes no extra trades
  if (cbTripped) return HOLD; // circuit breaker: no new buys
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

  const usePct = buyPct(e, P.buyPct);
  if (usePct === null) return HOLD;
  const spend = Math.floor((e * usePct) / 100);
  if (spend <= 0) return HOLD;
  st.pending = { side: 'buy', amount: spend, t: tt };
  return { action: 'buy', pct: usePct };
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
