// Clean hourly Solana paper bot: cross-sectional momentum rotation with a
// cash brake. Deterministic, no network, no clock, no randomness.
//
// Idea, in one paragraph: over a 72-hour forward window there is no time to
// wait for a slow signal, and buy-and-hold (equal slices of the whole
// universe, fully invested from bar 0) is the bar to beat. So the bot starts
// with a quality-tilted probe while it has no history, then every few hours
// ranks every symbol by volatility-adjusted momentum over several horizons,
// holds only the strongest names (never more than the 25% weight cap each),
// and scales total exposure by market breadth: broad strength means nearly
// fully invested, broad weakness means mostly cash. Weak or broken positions
// are sold first and replacements bought on the next bar, because a sell's
// proceeds cannot fund a buy in the same reply.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

type Order = BuyInput | SellInput;

const MAX_WEIGHT = 0.24; // stay a hair under the 2500 bps cap
const REBALANCE_EVERY = 12; // bars between scheduled rotations (fees punish churn)
const FIRST_ROTATION = 6; // bars of history before the first ranked target
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 600;
const PROBE_WEIGHT = 0.12; // per-symbol probe size before any history exists
const INCUMBENT_BONUS = 0.35; // a held name must be beaten clearly to be replaced
const PROBE_PREFERENCE = ['SOL', 'WETH', 'JITOSOL', 'RAY', 'POPCAT', 'WIF', 'FARTCOIN'];

// Close history per symbol, oldest first, in plain USDC prices.
const closes = new Map<string, number[]>();
// Highest close seen since the current position was opened (trailing exit).
const peakSinceEntry = new Map<string, number>();
// Target weights waiting for sell proceeds to land (bought next bar).
let pendingTarget: Map<string, number> | null = null;
let probeDone = false;
let filledTrades = 0;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

function ema(xs: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = xs[0];
  for (const x of xs.slice(1)) e = x * k + e * (1 - k);
  return e;
}

/** Log return over the last `h` bars, or null without enough history. */
function retOver(xs: number[], h: number): number | null {
  if (xs.length <= h) return null;
  return Math.log(xs[xs.length - 1] / xs[xs.length - 1 - h]);
}

/** Hourly volatility from recent log returns, floored so calm names do not explode. */
function hourlyVol(xs: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, xs.length - 24); i < xs.length; i++) {
    rets.push(Math.log(xs[i] / xs[i - 1]));
  }
  return Math.max(stdev(rets), 0.0025);
}

interface Ranked {
  symbol: string;
  score: number;
  mom6: number;
  vol: number;
}

/**
 * Score every symbol with enough history. Momentum is measured at 3/6/12/24h
 * (whatever exists yet), each horizon normalised by sqrt(h) * volatility so
 * horizons and symbols are comparable; a fast/slow EMA gap adds trend shape,
 * and distance below the recent high penalises names already rolling over.
 */
function rank(state: BarsState): Ranked[] {
  const out: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const xs = closes.get(symbol) ?? [];
    if (xs.length < 4) continue;
    const vol = hourlyVol(xs);
    let score = 0;
    let weightSum = 0;
    for (const [h, w] of [[3, 1.0], [6, 1.4], [12, 1.6], [24, 1.2]] as const) {
      const r = retOver(xs, h);
      if (r === null) continue;
      score += (w * r) / (Math.sqrt(h) * vol);
      weightSum += w;
    }
    if (weightSum === 0) continue;
    score /= weightSum;
    const fast = ema(xs.slice(-18), 6);
    const slow = ema(xs.slice(-36), 18);
    score += 0.6 * (Math.log(fast / slow) / (3 * vol));
    const recentHigh = Math.max(...xs.slice(-24));
    const drawdown = Math.log(xs[xs.length - 1] / recentHigh); // <= 0
    score += 0.8 * (drawdown / (4 * vol));
    // Do not chase a one-bar spike: an outsized last hour usually partly
    // retraces, and the fill is at the next open, after the move.
    const lastHour = retOver(xs, 1) ?? 0;
    if (lastHour > 2.5 * vol) score -= (lastHour / vol - 2.5) * 0.25;
    // Hysteresis: rotating costs ~30 bps round trip, so incumbents get a
    // head start and only a clearly stronger challenger displaces them.
    const held = state.positions.get(symbol);
    if (held && held.qty > 0n) score += INCUMBENT_BONUS;
    out.push({ symbol, score, mom6: retOver(xs, 6) ?? retOver(xs, 3) ?? 0, vol });
  }
  return out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
}

/**
 * Total exposure from breadth: the share of symbols with positive 6h momentum
 * and the median 12h momentum. Broad strength -> ~96% invested (enough to
 * keep up with a rising buy-and-hold); broad weakness -> a small toe-hold.
 */
function grossExposure(state: BarsState): number {
  const mom6: number[] = [];
  const mom12: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const xs = closes.get(symbol) ?? [];
    const r6 = retOver(xs, 6);
    const r12 = retOver(xs, 12) ?? r6;
    if (r6 !== null) mom6.push(r6);
    if (r12 !== null) mom12.push(r12);
  }
  if (mom6.length === 0) return 0.6;
  const breadth = mom6.filter((r) => r > 0).length / mom6.length;
  const sorted = [...mom12].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const trendBoost = Math.max(-0.3, Math.min(0.25, median * 4));
  let gross = Math.max(0.08, Math.min(0.96, 0.05 + 0.55 * breadth + trendBoost));
  // A clearly falling tape caps exposure no matter what breadth flickers say.
  if (median < -0.02) gross = Math.min(gross, 0.35);
  return gross;
}

/** Target weights: top names with a genuinely positive score, vol-tilted. */
function targetWeights(state: BarsState): Map<string, number> {
  const ranked = rank(state);
  const eligible = ranked.filter((r) => r.score > 0.15 && r.mom6 > -0.005).slice(0, 5);
  const target = new Map<string, number>();
  if (eligible.length === 0) return target;
  const gross = Math.min(grossExposure(state), eligible.length * MAX_WEIGHT);
  // Softmax-ish tilt toward the strongest, damped by volatility.
  const raw = eligible.map((r) => Math.exp(Math.max(-1, Math.min(1.5, r.score)) * 0.7) / Math.sqrt(r.vol / 0.01));
  const total = raw.reduce((a, b) => a + b, 0);
  eligible.forEach((r, i) => {
    target.set(r.symbol, Math.min(MAX_WEIGHT, (gross * raw[i]) / total));
  });
  return target;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos ? state.value(symbol, pos.qty) : 0n;
}

function equityFloat(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

/** Sell everything above target (fully if not targeted); returns the orders. */
function sellOrders(state: BarsState, target: Map<string, number>, minDrift: number): SellInput[] {
  const orders: SellInput[] = [];
  const equity = equityFloat(state);
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const value = Number(positionValue(state, symbol)) / 10 ** state.hello.capital.quote_scale;
    const want = (target.get(symbol) ?? 0) * equity;
    const excess = value - want;
    if (excess < Math.max(minDrift * equity, 1)) continue;
    // Sell the excess fraction of the position (all of it when untargeted).
    const frac = want <= 0 ? 1 : Math.min(1, excess / value);
    const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy up toward target with the cash actually on hand. */
function buyOrders(state: BarsState, target: Map<string, number>, minDrift: number): BuyInput[] {
  const orders: BuyInput[] = [];
  const scale = 10 ** state.hello.capital.quote_scale;
  const equity = equityFloat(state);
  let cash = Number(state.cash) / scale;
  const deficits: { symbol: string; deficit: number }[] = [];
  for (const [symbol, weight] of target) {
    const held = Number(positionValue(state, symbol)) / scale;
    const deficit = weight * equity - held;
    if (deficit > Math.max(minDrift * equity, 1)) deficits.push({ symbol, deficit });
  }
  const totalDeficit = deficits.reduce((a, d) => a + d.deficit, 0);
  if (totalDeficit <= 0 || cash <= 1) return orders;
  // If cash cannot cover every deficit, scale pro-rata rather than starving
  // the last name in line.
  const cover = Math.min(1, (cash * 0.995) / totalDeficit);
  for (const { symbol, deficit } of deficits) {
    let spend = deficit * cover;
    const room = Number(state.weightRoom(symbol)) / scale;
    spend = Math.min(spend, room * 0.99, cash * 0.995);
    if (spend < 1) continue;
    const units = BigInt(Math.floor(spend * scale));
    if (units < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: units, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders;
}

/** Broken positions leave immediately, rotation schedule or not. */
function emergencyExits(state: BarsState): SellInput[] {
  const orders: SellInput[] = [];
  const ranked = new Map(rank(state).map((r) => [r.symbol, r]));
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const xs = closes.get(symbol) ?? [];
    if (xs.length === 0) continue;
    const last = xs[xs.length - 1];
    const peak = Math.max(peakSinceEntry.get(symbol) ?? last, last);
    peakSinceEntry.set(symbol, peak);
    const value = positionValue(state, symbol);
    const pnlFrac = pos.cost > 0n ? Number(value - pos.cost) / Number(pos.cost) : 0;
    const r = ranked.get(symbol);
    const trailingBreak = last < peak * 0.93 && (r === undefined || r.mom6 < 0);
    const hardStop = pnlFrac < -0.07;
    if (trailingBreak || hardStop) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      peakSinceEntry.delete(symbol);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(price);
      if (xs.length > 96) xs.shift();
      closes.set(bar.symbol, xs);
    }
    if (state.warmingUp) return [];
    const tradeBar = state.seq - state.warmupBars;
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // Bar 0: no history yet. Probe the most liquid names at partial size so a
    // rising window is not watched from cash, then let the ranking take over.
    if (!probeDone) {
      const priced = PROBE_PREFERENCE.filter((s) => state.close(s) !== null);
      const others = state.hello.symbols.map((s) => s.symbol).filter((s) => !priced.includes(s) && state.close(s) !== null);
      const picks = [...priced, ...others].slice(0, Math.min(4, state.hello.caps.max_open_positions));
      if (picks.length === 0) return [];
      probeDone = true;
      const target = new Map(picks.map((s) => [s, PROBE_WEIGHT]));
      return buyOrders(state, target, 0).slice(0, maxOrders);
    }

    // Emergency exits pre-empt everything; replacements wait for the rotation.
    const exits = emergencyExits(state);
    if (exits.length > 0) {
      pendingTarget = null;
      return exits.slice(0, maxOrders);
    }

    // Yesterday's sells have landed: complete the pending rotation now.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buyOrders(state, target, 0.02).slice(0, maxOrders);
    }

    const scheduled = tradeBar >= FIRST_ROTATION && (tradeBar - FIRST_ROTATION) % REBALANCE_EVERY === 0;
    // Guardrail insurance: the minimum-trades bar must be cleared even in a
    // flat window where drift thresholds never trigger a rotation.
    const tradeStarved = tradeBar >= 40 && filledTrades < 8;
    if (!scheduled && !tradeStarved) return [];

    const minDrift = tradeStarved ? 0.008 : 0.05;
    let target = targetWeights(state);
    if (tradeStarved && target.size === 0) {
      // Nothing qualifies, but finishing under the minimum-trades guardrail
      // ranks below every entry that meets it: hold the two least-weak names
      // at small size rather than sitting in cash with too few trades.
      target = new Map(rank(state).slice(0, 2).map((r) => [r.symbol, 0.1]));
    }
    const sells = sellOrders(state, target, minDrift);
    if (sells.length > 0) {
      pendingTarget = target;
      // Buys that existing cash already covers need not wait a bar.
      const buys = buyOrders(state, target, minDrift);
      return [...sells, ...buys].slice(0, maxOrders);
    }
    return buyOrders(state, target, minDrift).slice(0, maxOrders);
  },
});
