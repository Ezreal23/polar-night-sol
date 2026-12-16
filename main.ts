// Polar Night SOL Hourly Sprint — long-only breakout bot for agent-fun/bars-replay/v1.
//
// Idea: in a 72-hour scored window with no warm-up, confirmed strength beats both
// blind holding (which eats the whole drawdown) and dip-buying (which catches
// falling meme coins). This bot only buys a symbol already proving strength: a
// close above its prior hourly highs, a rising trend filter, and positive
// multi-hour returns. A breadth gauge (how many of the seven names are trending
// up) sets the regime: broad strength means more names, bigger inverse-volatility
// weights and pyramiding into winners, so a real rip is actually owned; a broad
// downtrend means only the single strongest name at half size, so countertrend
// bounces cannot churn the account. Weights are capped per name, in total, and
// across the correlated SOL/JITOSOL pair. Exits are a volatility-scaled trailing
// stop, a hard stop, and a trend break, followed by a cooldown. An equity
// drawdown breaker shrinks, then stops, new risk.
//
// The 8-trade minimum is planned, not hoped for: a pacing schedule checks filled
// trades against the clock, lowers the entry bar in stages when behind (smaller
// sizes), and if winning positions are simply being held it trims a slice of the
// largest winner and re-buys it next bar — two real trades that keep the
// exposure. No fresh risk is opened near the end unless trades are still owed.
//
// Deterministic: no clock, no randomness, no network, no environment reads. Every
// decision is a pure function of the bars and fills received so far.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const UNIVERSE = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const PER_NAME_CAP = 0.23; // of equity; harness cap is 0.25
const MIN_TRADES = 8;
const ASSUMED_WINDOW = 72; // scored bars; only stages pacing / late relaxation

interface Series {
  closes: number[];
  highs: number[];
}

interface Holding {
  entryClose: number;
  peakClose: number;
  sinceSeq: number;
  adds: number;
}

const series = new Map<string, Series>();
const holdings = new Map<string, Holding>();
const cooldownUntil = new Map<string, number>();
const pendingBuyClose = new Map<string, number>();
const trimmedAwaitingRebuy = new Set<string>();
let filledTrades = 0;
let peakEquity = 0;
let halted = false;
let lastEntrySeq = -99;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function ret(values: number[], bars: number): number {
  const n = values.length;
  if (n <= bars) return values[n - 1]! / values[0]! - 1;
  return values[n - 1]! / values[n - 1 - bars]! - 1;
}

/** Hourly volatility: stdev of log returns over the last `bars` bars, floored. */
function vol(values: number[], bars: number): number {
  const n = values.length;
  const rs: number[] = [];
  for (let i = Math.max(1, n - bars); i < n; i++) rs.push(Math.log(values[i]! / values[i - 1]!));
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(0.0025, Math.sqrt(variance));
}

interface Candidate {
  symbol: string;
  score: number;
  vol: number;
  close: number;
  tier: 'full' | 'probe' | 'relaxed' | 'owed';
  addOn: boolean;
}

function evaluate(symbol: string, pressure: number, strong: boolean, weak: boolean): Candidate | null {
  const s = series.get(symbol);
  if (!s || s.closes.length < 7) return null;
  const closes = s.closes;
  const n = closes.length;
  const close = closes[n - 1]!;
  const v = vol(closes, 18);
  const emaFast = ema(closes, 6);
  const emaSlow = ema(closes, 18);
  const emaTrend = ema(closes, 9);
  const r3 = ret(closes, 3);
  const r6 = ret(closes, 6);
  const r12 = ret(closes, 12);
  const priorHigh = (bars: number) => Math.max(...s.highs.slice(Math.max(0, n - 1 - bars), n - 1));
  const score = r12 / (v * Math.sqrt(12)) + 0.5 * (r6 / (v * Math.sqrt(6))) + 0.25 * (r3 / (v * Math.sqrt(3)));
  const extension = close / emaFast - 1;
  const emaSlowRising = n >= 24 ? emaSlow > ema(closes.slice(0, n - 6), 18) : true;
  const held = holdings.get(symbol);
  const addOn = held !== undefined;

  // Add-on: pyramid into a held winner making a fresh high, at most twice.
  if (addOn) {
    if (
      held.adds < 2 &&
      n >= 13 &&
      close > priorHigh(12) &&
      close > held.entryClose * 1.02 &&
      emaFast > emaSlow &&
      extension < 0.07
    ) {
      return { symbol, score, vol: v, close, tier: 'full', addOn: true };
    }
    return null;
  }

  // Full size: confirmed breakout of the prior 12 hourly highs on a rising trend.
  // In a broad downtrend demand more absolute strength; countertrend bounces lie.
  if (
    n >= 15 &&
    close > priorHigh(12) * 1.003 &&
    emaFast > emaSlow &&
    emaSlowRising &&
    close > emaTrend &&
    r6 > 0.004 &&
    r12 > (weak ? 0.016 : 0.012) &&
    r3 > -0.002 &&
    extension < (strong ? 0.075 : 0.045) &&
    score > 0.9
  ) {
    return { symbol, score, vol: v, close, tier: 'full', addOn: false };
  }
  // Early probe: strong 6-hour breakout before a 12-hour history exists.
  if (
    n >= 8 &&
    !weak &&
    close > priorHigh(6) * 1.002 &&
    ema(closes, 3) > emaTrend &&
    r6 > 0.015 &&
    extension < 0.055
  ) {
    return { symbol, score, vol: v, close, tier: 'probe', addOn: false };
  }
  // Relaxed: no breakout demanded, but trend and momentum must still agree.
  if (pressure >= 1 && n >= 10 && emaFast > emaSlow && close > emaTrend && r6 > 0.002 && r12 > -0.01) {
    return { symbol, score, vol: v, close, tier: 'relaxed', addOn: false };
  }
  // Owed: trades are still owed late; take the least-bad uptrend, micro size.
  if (pressure >= 2 && r3 > -0.002 && close > ema(closes, 3) * 0.998) {
    return { symbol, score, vol: v, close, tier: 'owed', addOn: false };
  }
  return null;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const seq = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Fold fills: count trades, learn entry prices, start cooldowns on full exits.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filledTrades++;
      if (f.side === 'buy') {
        const c = pendingBuyClose.get(f.symbol) ?? series.get(f.symbol)?.closes.at(-1) ?? 0;
        const h = holdings.get(f.symbol);
        if (h) h.adds++;
        else holdings.set(f.symbol, { entryClose: c, peakClose: c, sinceSeq: seq, adds: 0 });
        trimmedAwaitingRebuy.delete(f.symbol);
      }
      if (f.side === 'sell' && !state.positions.has(f.symbol)) {
        holdings.delete(f.symbol);
        if (!trimmedAwaitingRebuy.has(f.symbol)) cooldownUntil.set(f.symbol, seq + 6);
      }
    }

    // Record this batch's bars (gaps simply leave a shorter series).
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const scale = 10 ** info.price_scale;
      const s = series.get(bar.symbol) ?? { closes: [], highs: [] };
      s.closes.push(Number(bar.c) / scale);
      s.highs.push(Number(bar.h) / scale);
      series.set(bar.symbol, s);
    }
    for (const symbol of [...holdings.keys()]) {
      if (!state.positions.has(symbol) && !trimmedAwaitingRebuy.has(symbol)) {
        holdings.delete(symbol);
        cooldownUntil.set(symbol, seq + 6);
      }
    }

    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (drawdown > 0.15) halted = true;
    if (state.warmingUp) return [];

    // Breadth regime: how many names trend up right now.
    let upCount = 0;
    let counted = 0;
    const medR12: number[] = [];
    for (const symbol of UNIVERSE) {
      const s = series.get(symbol);
      if (!s || s.closes.length < 10) continue;
      counted++;
      medR12.push(ret(s.closes, 12));
      if (s.closes[s.closes.length - 1]! > ema(s.closes, 9) && ret(s.closes, 6) > 0) upCount++;
    }
    medR12.sort((a, b) => a - b);
    const medianR12 = medR12.length ? medR12[Math.floor(medR12.length / 2)]! : 0;
    const strong = counted >= 5 && upCount >= 5 && medianR12 > 0.015;
    const weak = counted >= 5 && (upCount <= 2 || medianR12 < -0.015);

    // ---- Exits first: trailing stop, hard stop, trend break, drawdown halt.
    for (const [symbol, pos] of state.positions) {
      const s = series.get(symbol);
      if (!s || s.closes.length === 0) continue;
      const close = s.closes[s.closes.length - 1]!;
      const h = holdings.get(symbol) ?? { entryClose: close, peakClose: close, sinceSeq: seq, adds: 0 };
      h.peakClose = Math.max(h.peakClose, close);
      holdings.set(symbol, h);
      const v = vol(s.closes, 18);
      const inProfit = h.peakClose > h.entryClose * 1.03;
      const trail = inProfit ? Math.max(0.032, Math.min(0.07, 4.2 * v)) : Math.max(0.022, Math.min(0.055, 3.2 * v));
      const heldBars = seq - h.sinceSeq;
      const trendBreak = s.closes.length >= 10 && close < ema(s.closes, 9) && ret(s.closes, 6) < -0.01;
      const shouldSell =
        halted ||
        close < h.peakClose * (1 - trail) ||
        close < h.entryClose * 0.96 ||
        (heldBars >= 3 && trendBreak);
      const valueUsd = Number(state.value(symbol, pos.qty)) / 1e6;
      if (shouldSell && valueUsd >= 25) orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 600 });
    }
    // Sell proceeds never fund same-reply buys; re-enter from the next bar.
    if (orders.length > 0) return orders;

    // ---- Trade pacing: are we on schedule for the 8-trade minimum?
    const owed = MIN_TRADES - filledTrades;
    const paceTarget = seq >= 54 ? 8 : seq >= 44 ? 6 : seq >= 34 ? 5 : seq >= 24 ? 3 : 0;
    let pressure = 0;
    if (owed > 0 && filledTrades < paceTarget) pressure = 1;
    if (owed > 0 && seq >= 50) pressure = Math.max(pressure, 1);
    if (owed >= 2 && seq >= 58) pressure = 2;
    if (owed >= 3 && seq >= 46) pressure = 2;
    if (owed > 0 && seq >= 64) pressure = 2;

    const barsLeft = ASSUMED_WINDOW - seq;
    if (barsLeft <= 3 && owed <= 0) return [];
    if (halted && pressure < 2) return [];

    const maxPositions = strong ? 6 : 4;
    const totalCap = strong ? 0.92 : weak ? 0.35 : 0.85;
    const solPairCap = strong ? 0.34 : 0.28;

    let exposure = 0;
    let solPair = 0;
    for (const [symbol, pos] of state.positions) {
      const w = Number(state.value(symbol, pos.qty)) / 1e6 / equity;
      exposure += w;
      if (symbol === 'SOL' || symbol === 'JITOSOL') solPair += w;
    }

    // If behind pace with nothing to buy, trim a slice of the largest holding;
    // it is re-bought next bar (see trimmedAwaitingRebuy), keeping exposure.
    const universe = state.hello.symbols.map((s) => s.symbol).filter((s) => UNIVERSE.includes(s));
    const candidates: Candidate[] = [];
    for (const symbol of universe) {
      const isHeld = state.positions.has(symbol);
      if (!isHeld && (cooldownUntil.get(symbol) ?? -1) > seq && pressure < 2) continue;
      if (!isHeld && !strong && pressure === 0 && seq - lastEntrySeq < 3) continue;
      if (!isHeld && state.positions.size >= maxPositions && !trimmedAwaitingRebuy.has(symbol)) {
        // still allow add-ons below; new names need a free slot
        continue;
      }
      const c = evaluate(symbol, pressure, strong, weak);
      if (c) candidates.push(c);
    }
    // Re-buy of a trimmed slice outranks everything: it restores exposure.
    for (const symbol of trimmedAwaitingRebuy) {
      if (state.positions.has(symbol) && !candidates.some((c) => c.symbol === symbol)) {
        const s = series.get(symbol);
        if (s) {
          candidates.unshift({
            symbol,
            score: 1e9,
            vol: vol(s.closes, 18),
            close: s.closes[s.closes.length - 1]!,
            tier: 'relaxed',
            addOn: true,
          });
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    if (candidates.length === 0 && pressure >= 1 && state.positions.size > 0 && seq < ASSUMED_WINDOW - 6) {
      // Trim the largest position by 35% to bank a trade; re-buy next bar.
      let best: string | null = null;
      let bestValue = 0;
      for (const [symbol, pos] of state.positions) {
        const value = Number(state.value(symbol, pos.qty)) / 1e6;
        if (value > bestValue) {
          bestValue = value;
          best = symbol;
        }
      }
      if (best && bestValue > 600) {
        const pos = state.positions.get(best)!;
        trimmedAwaitingRebuy.add(best);
        return [{ side: 'sell', symbol: best, qty: (pos.qty * 35n) / 100n, max_slippage_bps: 400 }];
      }
    }
    if (candidates.length === 0 && pressure >= 2 && seq >= 60) {
      // Last resort for owed trades: micro round-trip in the calmest name.
      let calm: string | null = null;
      let calmVol = Infinity;
      for (const symbol of universe) {
        const s = series.get(symbol);
        if (!s || state.positions.has(symbol)) continue;
        const v = vol(s.closes, 18);
        if (v < calmVol) {
          calmVol = v;
          calm = symbol;
        }
      }
      if (calm) {
        const s = series.get(calm)!;
        candidates.push({ symbol: calm, score: 0, vol: calmVol, close: s.closes[s.closes.length - 1]!, tier: 'owed', addOn: false });
      }
    }

    const ddScale = drawdown > 0.1 ? 0 : drawdown > 0.06 ? 0.5 : 1;
    let cashLeft = Number(state.cash) / 1e6;
    let barBudget = equity * 0.35;
    let newNames = 0;
    const maxNewPerBar = strong ? 2 : 1;

    for (const c of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      if (!c.addOn && newNames >= maxNewPerBar) continue;
      if (!c.addOn && state.positions.size + newNames >= maxPositions) continue;
      if (weak && !c.addOn && newNames >= 1 && c.tier !== 'owed') continue;
      // Inverse-volatility weight, scaled by regime.
      const coeff = strong ? 0.0023 : 0.0018;
      let weight = Math.min(PER_NAME_CAP, coeff / c.vol);
      if (c.addOn) weight *= 0.35;
      if (c.tier === 'probe') weight *= strong ? 0.7 : 0.55;
      if (c.tier === 'relaxed') weight *= 0.45;
      if (c.tier === 'owed') weight = Math.min(weight, 0.05);
      if (weak && c.tier === 'full') weight *= 0.5;
      if (c.tier === 'full' || c.tier === 'probe') weight *= ddScale;
      if (weight <= 0) continue;
      // Respect per-name room including what is already held (add-ons).
      const heldValue = state.positions.has(c.symbol)
        ? Number(state.value(c.symbol, state.positions.get(c.symbol)!.qty)) / 1e6 / equity
        : 0;
      weight = Math.min(weight, PER_NAME_CAP - heldValue, totalCap - exposure);
      if (c.symbol === 'SOL' || c.symbol === 'JITOSOL') weight = Math.min(weight, solPairCap - solPair);
      const notional = Math.min(weight * equity, cashLeft * 0.995, barBudget);
      if (notional < 250) continue;
      const units = BigInt(Math.floor(notional * 1e6));
      if (units < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol: c.symbol, notional_quote_units: units, max_slippage_bps: 240 });
      pendingBuyClose.set(c.symbol, c.close);
      exposure += notional / equity;
      if (c.symbol === 'SOL' || c.symbol === 'JITOSOL') solPair += notional / equity;
      cashLeft -= notional;
      barBudget -= notional;
      if (!c.addOn) { newNames++; lastEntrySeq = seq; }
    }
    return orders;
  },
});
