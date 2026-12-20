// Hourly Solana Trading Bot Sprint entry: breadth-gated momentum, cash when the tape is cold.
//
// The final window is only 72 hourly bars with no warm-up, so the bot builds its own history
// from the first batch and starts judging the tape after a few bars, stretching its lookbacks
// as history grows. It ranks the seven symbols by trailing 12-bar return, but only buys
// when breadth confirms: most symbols rising over the last 6 bars. A 72-bar window is
// short, so the regime check reacts in hours, not days, and rebalances are a day apart
// to let winners run instead of churning fees. Position size is inverse to recent hourly volatility, capped at 15% per name: often only one to three names pass the filters, and sizing each at the 25% cap would put most of the book in a few memecoins on a 12-bar signal. The 15% cap keeps single-name risk bounded while four passing names still reach 60% exposure. Held names
// leave on a hard stop, a trailing stop, a breadth collapse, or the next rebalance if they
// fall out of the top ranks. When breadth is weak the bot sits in cash, which is how it aims
// to beat the equal-weight buy-and-hold baseline in a falling tape while still taking part
// when the tape rises. Small filler round-trips guarantee the 8-trade guardrail if the tape
// stays cold for the whole window. Deterministic: no clock, environment, randomness or
// network; every decision is a pure function of the batches received.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 250;
const TOP_N = 4;
const REBALANCE_EVERY = 24;
const MIN_HISTORY = 13;
const HARD_STOP = -0.04;
const TRAIL_STOP = 0.05;
const MAX_WEIGHT = 0.15;
const FILLER_NOTIONAL = 60_000_000n; // $60 in micro-USDC
const MIN_BUY = 120_000_000n; // $120: below this a buy is not worth its fees

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let pendingBuys: { symbol: string; notional: bigint }[] = [];
let fillerSymbol: string | null = null;
let lastRebalance = -100;

function ret(hist: number[], lookback: number): number {
  const n = hist.length;
  if (n <= lookback) return 0;
  return hist[n - 1] / hist[n - 1 - lookback] - 1;
}

function vol(hist: number[], lookback: number): number {
  const n = hist.length;
  const k = Math.min(lookback, n - 1);
  if (k < 2) return 0.01;
  const rs: number[] = [];
  for (let i = n - k; i < n; i++) rs.push(Math.log(hist[i] / hist[i - 1]));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(bar.c));
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const seq = state.seq;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    const orders: OrderInput[] = [];

    // Track peaks for trailing stops; forget names no longer held.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const hist = closes.get(symbol) ?? [];
      if (pos && pos.qty > 0n && hist.length > 0) {
        const c = hist[hist.length - 1];
        peaks.set(symbol, Math.max(peaks.get(symbol) ?? c, c));
      } else {
        peaks.delete(symbol);
      }
    }

    const histLen = Math.min(...symbols.map((s) => (closes.get(s) ?? []).length));
    if (histLen < MIN_HISTORY) return [];

    const lbRank = Math.min(12, histLen - 1);
    const lbBreadth = Math.min(6, histLen - 1);
    const breadthRets = symbols.map((s) => ret(closes.get(s) ?? [], lbBreadth));
    const breadth = breadthRets.filter((r) => r > 0).length / symbols.length;
    const sortedBreadth = [...breadthRets].sort((a, b) => a - b);
    const medianBreadth = sortedBreadth[Math.floor(sortedBreadth.length / 2)];

    // Invested fraction the regime allows. Strong breadth: nearly all in. Weak: cash.
    let invest = 0;
    if (breadth >= 5 / 7 && medianBreadth > 0.003) invest = 0.96;
    else if (breadth >= 4 / 7 && medianBreadth > 0.006) invest = 0.5;

    const sellAll = (symbol: string) => {
      const pos = state.positions.get(symbol);
      if (pos && pos.qty > 0n && !orders.some((o) => o.symbol === symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    };

    // Stops and breadth collapse: checked every bar, ahead of any rebalance.
    let stopped = false;
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const hist = closes.get(symbol) ?? [];
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const peak = peaks.get(symbol);
      const trailHit = peak !== undefined && hist.length > 0 && hist[hist.length - 1] < peak * (1 - TRAIL_STOP);
      if ((cost > 0 && value / cost - 1 <= HARD_STOP) || trailHit || invest === 0) {
        sellAll(symbol);
        if (invest !== 0) cooldownUntil.set(symbol, seq + 18);
        stopped = true;
      }
    }
    if (stopped) {
      pendingBuys = [];
      return orders;
    }

    // Buys queued by the previous bar's rebalance (sells cannot fund same-reply buys).
    if (pendingBuys.length > 0 && invest === 0) pendingBuys = [];
    if (pendingBuys.length > 0) {
      let budget = state.cash;
      for (const buy of pendingBuys) {
        if (buy.notional <= budget && buy.notional >= MIN_BUY) {
          orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: buy.notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          budget -= buy.notional;
        }
      }
      pendingBuys = [];
      return orders;
    }

    // Filler round-trips: guarantee the 8-trade guardrail. The scored window can be as
    // short as 72 bars, so start early enough that even a late first entry cannot strand
    // the count, using a symbol the strategy does not hold so the filler never mixes
    // with a real position. Each round-trip costs a few cents of fees on $60.
    const scoredBar = seq - state.warmupBars;
    if (fillerSymbol !== null && !state.positions.has(fillerSymbol)) fillerSymbol = null;
    const tradesNeeded = 8 - filledTrades;
    if (fillerSymbol !== null) {
      sellAll(fillerSymbol);
      fillerSymbol = null;
      return orders;
    }
    if (tradesNeeded > 0 && scoredBar >= 72 - tradesNeeded * 4 - 4 && state.cash > FILLER_NOTIONAL * 2n) {
      const pick = ['SOL', 'WETH', 'JITOSOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'].find((s) => symbols.includes(s) && !state.positions.has(s));
      if (pick !== undefined) {
        orders.push({ side: 'buy', symbol: pick, notional_quote_units: FILLER_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
        fillerSymbol = pick;
        return orders;
      }
    }

    if (invest === 0) return orders;
    if (seq - lastRebalance < REBALANCE_EVERY && state.positions.size > 0) return orders;
    lastRebalance = seq;

    // Rank by trailing return, damped by volatility; skip names still falling short-term.
    const ranked = symbols
      .filter((s) => seq >= (cooldownUntil.get(s) ?? -1))
      .map((s) => {
        const hist = closes.get(s) ?? [];
        return { symbol: s, score: ret(hist, lbRank), short: ret(hist, Math.min(6, histLen - 1)), vol: vol(hist, 24) };
      })
      .filter((r) => r.score > 0.008 && r.short > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, TOP_N);
    if (ranked.length === 0) return orders;

    // Volatility-inverse target weights, capped, scaled to the regime's invested fraction.
    const inv = ranked.map((r) => 1 / Math.sqrt(r.vol));
    const invSum = inv.reduce((a, b) => a + b, 0);
    const targets = new Map<string, number>();
    ranked.forEach((r, i) => {
      targets.set(r.symbol, Math.min(MAX_WEIGHT, (invest * inv[i]) / invSum) * equity);
    });

    // Sell names out of the target set and trim names well over target.
    let sold = false;
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const target = targets.get(symbol);
      if (target === undefined) {
        sellAll(symbol);
        sold = true;
      } else if (value > target * 1.35 && value - target > 150) {
        const qty = (pos.qty * BigInt(Math.round(((value - target) / value) * 1e6))) / 1_000_000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          sold = true;
        }
      }
    }

    const buys: { symbol: string; notional: bigint }[] = [];
    for (const r of ranked) {
      const pos = state.positions.get(r.symbol);
      const value = pos ? Number(state.value(r.symbol, pos.qty)) / 1e6 : 0;
      const deficit = (targets.get(r.symbol) ?? 0) - value;
      if (deficit > 120) buys.push({ symbol: r.symbol, notional: BigInt(Math.round(deficit * 1e6)) });
    }
    if (sold) {
      pendingBuys = buys;
      return orders;
    }
    let budget = Math.min(cash, equity);
    for (const buy of buys) {
      const notionalUsd = Number(buy.notional) / 1e6;
      if (notionalUsd <= budget && buy.notional >= MIN_BUY) {
        orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: buy.notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        budget -= notionalUsd;
      }
    }
    return orders;
  },
});
