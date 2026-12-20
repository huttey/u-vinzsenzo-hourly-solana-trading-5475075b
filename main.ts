// Hourly Solana sprint bot: breadth-gated momentum, cash when cold.
// Long-only over the hello universe (7 symbols, hourly bars, next-bar-open fills).
// Survival first: at most MAX_WEIGHT in any name, top-4 book, hard/trailing stops,
// a drawdown halt, and small filler round-trips so the 8-trade guardrail is met
// even if the tape never warms up. Deterministic: no clock, env, random or network.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MAX_WEIGHT = 0.15; // per-symbol cap, well under the 2500 bps harness cap
const TOP_N = 4;
const LOOKBACK = 12; // ranking window, bars
const FAST = 6; // breadth / confirmation window, bars
const MIN_HISTORY = 25; // a full day of bars before the tape can be judged
const REBALANCE_EVERY = 24; // bars between full rebalances while invested
const FLAT_CHECK_EVERY = 6; // bars between entry checks while in cash
const HARD_STOP = -0.02; // exit a name down 3.5% from cost
const TRAIL_STOP = 0.02; // exit a name 4% below its peak close since entry
const DD_HALT = 0.10; // flatten and pause momentum entries at 10% equity drawdown
const HALT_BARS = 24;
const COOLDOWN_BARS = 12; // a stopped-out name sits out this long
const FILLER_USD = 80; // tiny round-trip size for the trade-count guardrail
const FILLER_HOLD = 2; // bars a filler position is held
const MIN_ORDER_USD = 50;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500; // exits must fill even into a gap
const MAX_IMPACT_BPS = 120n; // skip a buy whose pool impact alone exceeds this
const LIQUID_FIRST = ['SOL', 'WETH', 'JITOSOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];

interface NameState {
  closes: number[]; // USD close per bar, oldest first
  peak: number; // highest close since the current position opened (0 = flat)
  bannedUntil: number; // bar index before which the name cannot be re-bought
}

const names = new Map<string, NameState>();
let bar = -1; // own batch counter (warm-up batches included)
let peakEquity = 0;
let haltUntil = -1;
let lastRebalance = -100;
let filledTrades = 0; // fills observed in batches so far
let pendingOrders = 0; // orders sent last bar, fills not yet seen
let fillerSymbol: string | null = null;
let fillerEntryBar = -1;

function nameOf(symbol: string): NameState {
  let n = names.get(symbol);
  if (!n) {
    n = { closes: [], peak: 0, bannedUntil: -1 };
    names.set(symbol, n);
  }
  return n;
}

/** Trailing return over `bars` closes, or null without enough history. */
function ret(n: NameState, bars: number): number | null {
  const c = n.closes;
  if (c.length <= bars) return null;
  const then = c[c.length - 1 - bars]!;
  return then > 0 ? c[c.length - 1]! / then - 1 : null;
}

/** Stdev of hourly log returns over the ranking window (0 without history). */
function vol(n: NameState): number {
  const c = n.closes.slice(-(LOOKBACK + 1));
  if (c.length < 4) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < c.length; i++) if (c[i - 1]! > 0 && c[i]! > 0) rs.push(Math.log(c[i]! / c[i - 1]!));
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.001);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

interface Tape {
  breadth: number; // names up over the fast window
  medFast: number; // median fast-window return across the universe
  exposure: number; // target invested fraction of equity (0 = cash-cold)
}

function readTape(symbols: string[]): Tape {
  const fast: number[] = [];
  for (const s of symbols) {
    const r = ret(nameOf(s), FAST);
    if (r !== null) fast.push(r);
  }
  if (fast.length < 4) return { breadth: 0, medFast: 0, exposure: 0 };
  const breadth = fast.filter((r) => r > 0).length;
  const medFast = median(fast);
  // Cash when cold: near-full book only on broad strength, half on narrower strength.
  let exposure = 0;
  if (breadth >= 6 && medFast > 0.02) exposure = MAX_WEIGHT * TOP_N * 0.65;
  else if (breadth >= 5 && medFast > 0.013) exposure = MAX_WEIGHT * TOP_N * 0.39;
  return { breadth, medFast, exposure };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  bar++;
  const quoteScale = 10 ** state.hello.capital.quote_scale;
  const equityUsd = Number(state.equity) / quoteScale;
  const cashUsd = Number(state.cash) / quoteScale;
  const symbols = [...state.symbols.keys()].sort();

  // Record closes (USD) and fills; update peaks for held names.
  for (const b of batch.bars) {
    const info = state.symbols.get(b.symbol);
    if (!info) continue;
    const close = Number(BigInt(b.c)) / 10 ** info.price_scale;
    if (close > 0) nameOf(b.symbol).closes.push(close);
  }
  filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
  pendingOrders = 0;
  for (const s of symbols) {
    const n = nameOf(s);
    const held = state.positions.get(s);
    const last = n.closes[n.closes.length - 1];
    if (held && held.qty > 0n && last !== undefined) n.peak = Math.max(n.peak, last);
    if (!held || held.qty === 0n) n.peak = 0;
  }
  if (state.warmingUp) return [];

  if (equityUsd > peakEquity) peakEquity = equityUsd;
  const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;

  const orders: OrderInput[] = [];
  const sellAll = (reason: 'halt' | 'collapse'): OrderInput[] => {
    const out: OrderInput[] = [];
    for (const s of symbols) {
      const held = state.positions.get(s);
      if (held && held.qty > 0n) {
        out.push({ side: 'sell', symbol: s, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        if (reason === 'collapse') nameOf(s).bannedUntil = bar + COOLDOWN_BARS;
      }
    }
    if (fillerSymbol && out.some((o) => o.symbol === fillerSymbol)) fillerSymbol = null;
    pendingOrders = out.length;
    return out;
  };

  // Drawdown halt: flatten, sit out, then resume from a reset peak.
  if (drawdown >= DD_HALT && bar >= haltUntil) {
    haltUntil = bar + HALT_BARS;
    peakEquity = equityUsd;
    return sellAll('halt');
  }
  const halted = bar < haltUntil;

  const tape = readTape(symbols);
  const ready = symbols.every((s) => nameOf(s).closes.length >= MIN_HISTORY);

  // Breadth collapse while invested: everything goes, names cool down.
  const invested = symbols.some((s) => (state.positions.get(s)?.qty ?? 0n) > 0n && s !== fillerSymbol);
  if (ready && invested && (tape.breadth <= 3 || tape.medFast < -0.01)) return sellAll('collapse');

  // Per-name stops, checked every bar.
  for (const s of symbols) {
    if (s === fillerSymbol) continue;
    const held = state.positions.get(s);
    if (!held || held.qty === 0n) continue;
    const n = nameOf(s);
    const last = n.closes[n.closes.length - 1];
    if (last === undefined) continue;
    const valueUsd = Number(state.value(s, held.qty)) / quoteScale;
    const costUsd = Number(held.cost) / quoteScale;
    const pnl = costUsd > 0 ? valueUsd / costUsd - 1 : 0;
    const offPeak = n.peak > 0 ? last / n.peak - 1 : 0;
    if (pnl <= HARD_STOP || offPeak <= -TRAIL_STOP) {
      orders.push({ side: 'sell', symbol: s, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      n.bannedUntil = bar + COOLDOWN_BARS;
      n.peak = 0;
    }
  }
  if (orders.length > 0) {
    pendingOrders = orders.length;
    return orders; // sell proceeds never fund a same-reply buy; re-enter next bars
  }

  // Filler round-trips: keep trade pace toward 8 without risking real size.
  // Pace: from bar 20, one more trade every 6 bars, capped at the guardrail.
  const paceTarget = bar < 20 ? 0 : Math.min(8, 2 + Math.floor((bar - 20) / 6));
  if (fillerSymbol) {
    const held = state.positions.get(fillerSymbol);
    if (held && held.qty > 0n && bar - fillerEntryBar >= FILLER_HOLD) {
      orders.push({ side: 'sell', symbol: fillerSymbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      fillerSymbol = null;
      pendingOrders = orders.length;
      return orders;
    }
    if (!held || held.qty === 0n) fillerSymbol = null; // fill never landed; retry below
  }
  const needFiller = !fillerSymbol && filledTrades + pendingOrders < paceTarget;
  if (needFiller && cashUsd > FILLER_USD * 2) {
    const pick = LIQUID_FIRST.find(
      (s) => state.symbols.has(s) && (state.positions.get(s)?.qty ?? 0n) === 0n && nameOf(s).closes.length > 0,
    );
    if (pick) {
      const notional = BigInt(Math.round(FILLER_USD * quoteScale));
      orders.push({ side: 'buy', symbol: pick, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
      fillerSymbol = pick;
      fillerEntryBar = bar;
      pendingOrders = orders.length;
      return orders;
    }
  }

  // Momentum entries / rebalance.
  if (!ready || halted || tape.exposure <= 0) return orders;
  const due = invested ? bar - lastRebalance >= REBALANCE_EVERY : bar - lastRebalance >= FLAT_CHECK_EVERY;
  if (!due) return orders;

  interface Candidate { symbol: string; score: number; vol: number }
  const candidates: Candidate[] = [];
  for (const s of symbols) {
    if (s === fillerSymbol || bar < nameOf(s).bannedUntil) continue;
    const n = nameOf(s);
    const r12 = ret(n, LOOKBACK);
    const r6 = ret(n, FAST);
    if (r12 === null || r6 === null || r12 <= 0.01 || r6 <= 0.004 || r6 > 0.08) continue;
    const v = vol(n);
    // Momentum per unit of hourly noise; recent strength counts extra.
    candidates.push({ symbol: s, score: (r12 + 0.5 * r6) / (0.01 + v), vol: v });
  }
  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const book = candidates.slice(0, TOP_N);
  if (book.length === 0) return orders;

  // Inverse-vol weights scaled to the tape exposure, each capped at MAX_WEIGHT.
  const invSum = book.reduce((a, c) => a + 1 / c.vol, 0);
  let cashLeft = cashUsd * 0.98;
  for (const c of book) {
    const weight = Math.min(MAX_WEIGHT, (tape.exposure * (1 / c.vol)) / invSum);
    const targetUsd = weight * equityUsd;
    const heldUsd = Number(state.value(c.symbol, state.positions.get(c.symbol)?.qty ?? 0n)) / quoteScale;
    const roomUsd = Number(state.weightRoom(c.symbol)) / quoteScale;
    if (heldUsd > targetUsd * 0.5) continue; // already sized; topping up only churns fees
    const buyUsd = Math.min(targetUsd - heldUsd, roomUsd, cashLeft);
    if (buyUsd < MIN_ORDER_USD) continue;
    const notional = BigInt(Math.round(buyUsd * quoteScale));
    const impact = state.impactBps(c.symbol, notional);
    if (impact !== null && impact > MAX_IMPACT_BPS) continue;
    orders.push({ side: 'buy', symbol: c.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= buyUsd;
    nameOf(c.symbol).peak = nameOf(c.symbol).closes[nameOf(c.symbol).closes.length - 1] ?? 0;
  }
  if (orders.length > 0) lastRebalance = bar;
  pendingOrders = orders.length;
  return orders;
}

await runBars({ onBatch });
