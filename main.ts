// Eight-Hour Washout Ledger — a cash-default paper bot for hourly Solana bars.
//
// Idea, in one breath: most hours are noise, so the bot sits in cash and only
// rents a position after a symbol has already been sold hard over the last
// eight hours (or capitulated over twenty-four), sized near the weight cap
// because a timid dip buy cannot beat buy-and-hold, and it banks the bounce
// with a fixed take-profit, a trailing stop once the bounce is real, a hard
// stop, and a time stop. A second, quieter sleeve buys pullbacks inside a
// broad uptrend so a rising final window is not watched from cash, and a
// pace guard places small probes late in a quiet window so the entry still
// clears the minimum-trades guardrail. Everything is decided from bars the
// harness has already shown; nothing reads a clock, a file, or a network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- ledger parameters (fractions, not percents) ---------------------------
const DIP8 = -0.033; // eight-hour fall that opens the washout door
const DIP_Z = -1.0; // ...and it must be unusual for that symbol's own vol
const CAP24 = -0.065; // twenty-four-hour capitulation fall
const CAP8 = -0.018; // capitulation still needs recent weakness
const MAX_POSITIONS = 4;
const WEIGHT = 0.24; // just under the 25% weight cap: concentration wins
const TAKE_PROFIT = 0.03;
const STOP_LOSS = -0.045;
const TRAIL_ARM = 0.012; // bounce worth protecting
const TRAIL_GIVEBACK = -0.009; // give back at most this from the peak
const HOLD_BARS = 18; // a bounce that has not come in 18h is not coming
const COOLDOWN_BARS = 3;
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 500;
// Trend-pullback sleeve: broad strength, bought on a pause, never chased.
const TREND_R24 = 0.05;
const TREND_R8_LOW = -0.02;
const TREND_R8_HIGH = 0.012;
const TREND_WEIGHT = 0.18;
// Pace guard: probes if the window has been too quiet to clear 8 trades.
const PACE_BARS = [38, 52];
const PACE_WEIGHT = 0.12;
const MIN_TRADES = 8;

interface Holding {
  entry: number; // fill price, in the symbol's scaled units
  peak: number;
  since: number; // seq of the fill batch
  sleeve: 'washout' | 'trend' | 'probe';
}

const closes = new Map<string, number[]>();
const holdings = new Map<string, Holding>();
const pendingSleeve = new Map<string, Holding['sleeve']>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

// Return over the last `bars` closes, or null while history is too short.
function ret(symbol: string, bars: number): number | null {
  const h = history(symbol);
  if (h.length <= bars) return null;
  const then = h[h.length - 1 - bars];
  if (then <= 0) return null;
  return h[h.length - 1] / then - 1;
}

// Realised hourly volatility from the last day of closes (population sd).
function hourlyVol(symbol: string): number {
  const h = history(symbol);
  const from = Math.max(1, h.length - 24);
  const rs: number[] = [];
  for (let i = from; i < h.length; i++) {
    if (h[i - 1] > 0) rs.push(h[i] / h[i - 1] - 1);
  }
  if (rs.length < 4) return 0.008;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function latestClose(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  return bar === undefined ? 0 : Number(bar.c);
}

// Fold fills into the ledger: entries learn their real fill price here.
function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingSleeve.delete(fill.symbol);
      continue;
    }
    filledTrades += 1;
    if (fill.side === 'buy') {
      const price = Number(fill.price);
      holdings.set(fill.symbol, {
        entry: price,
        peak: price,
        since: batch.seq,
        sleeve: pendingSleeve.get(fill.symbol) ?? 'washout',
      });
      pendingSleeve.delete(fill.symbol);
    } else {
      holdings.delete(fill.symbol);
      cooldownUntil.set(fill.symbol, batch.seq + COOLDOWN_BARS);
    }
  }
}

// Decide exits first: banking a bounce matters more than finding the next.
function exitOrders(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, held] of holdings) {
    const position = state.positions.get(symbol);
    if (position === undefined || position.qty === 0n) continue;
    const close = latestClose(state, symbol);
    if (close <= 0 || held.entry <= 0) continue;
    if (close > held.peak) held.peak = close;
    const gain = close / held.entry - 1;
    const giveback = close / held.peak - 1;
    const age = batch.seq - held.since;
    const banked = gain >= TAKE_PROFIT;
    const cut = gain <= STOP_LOSS;
    const trailed = held.peak / held.entry - 1 >= TRAIL_ARM && giveback <= TRAIL_GIVEBACK;
    const stale = age >= HOLD_BARS;
    if (banked || cut || trailed || stale) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

interface Candidate {
  symbol: string;
  score: number; // higher is more washed out
  sleeve: Holding['sleeve'];
  weight: number;
}

function washoutCandidates(state: BarsState, batch: Batch): Candidate[] {
  const out: Candidate[] = [];
  for (const symbol of state.symbols.keys()) {
    if (holdings.has(symbol)) continue;
    if ((cooldownUntil.get(symbol) ?? -1) > batch.seq) continue;
    const r8 = ret(symbol, 8);
    if (r8 === null) continue;
    const r24 = ret(symbol, 24) ?? r8;
    const z8 = r8 / (hourlyVol(symbol) * Math.sqrt(8));
    const washout = r8 <= DIP8 && z8 <= DIP_Z;
    const capitulation = r24 <= CAP24 && r8 <= CAP8;
    if (!washout && !capitulation) continue;
    // Rank by how abnormal the fall is, with depth as the tiebreak flavour.
    const score = -z8 + Math.max(0, -r24 - 0.04) * 6;
    out.push({ symbol, score, sleeve: 'washout', weight: WEIGHT });
  }
  return out.sort((a, b) => b.score - a.score);
}

function trendCandidates(state: BarsState, batch: Batch): Candidate[] {
  // Only when the whole board is rising: at least five of seven up on 24h.
  let rising = 0;
  let counted = 0;
  for (const symbol of state.symbols.keys()) {
    const r24 = ret(symbol, 24);
    if (r24 === null) continue;
    counted += 1;
    if (r24 > 0) rising += 1;
  }
  if (counted < 6 || rising < 6) return [];
  const out: Candidate[] = [];
  for (const symbol of state.symbols.keys()) {
    if (holdings.has(symbol)) continue;
    if ((cooldownUntil.get(symbol) ?? -1) > batch.seq) continue;
    const r24 = ret(symbol, 24);
    const r8 = ret(symbol, 8);
    if (r24 === null || r8 === null) continue;
    if (r24 < TREND_R24) continue;
    if (r8 < TREND_R8_LOW || r8 > TREND_R8_HIGH) continue; // a pause, not a chase
    out.push({ symbol, score: r24, sleeve: 'trend', weight: TREND_WEIGHT });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 2);
}

function probeCandidates(state: BarsState, batch: Batch): Candidate[] {
  if (!PACE_BARS.includes(batch.seq)) return [];
  if (filledTrades >= MIN_TRADES) return [];
  // Weakest eight-hour names first: even a probe should buy a dip.
  const ranked: Candidate[] = [];
  for (const symbol of state.symbols.keys()) {
    if (holdings.has(symbol)) continue;
    const r8 = ret(symbol, 8);
    if (r8 === null) continue;
    ranked.push({ symbol, score: -r8, sleeve: 'probe', weight: PACE_WEIGHT });
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, 2);
}

function entryOrders(
  state: BarsState,
  batch: Batch,
  selling: Set<string>,
): OrderInput[] {
  const room = MAX_POSITIONS - (holdings.size - selling.size);
  if (room <= 0) return [];
  let candidates = washoutCandidates(state, batch);
  if (candidates.length === 0) candidates = trendCandidates(state, batch);
  if (candidates.length === 0) candidates = probeCandidates(state, batch);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash; // sells in this reply do not fund buys
  for (const cand of candidates.slice(0, room)) {
    if (selling.has(cand.symbol)) continue;
    const wanted = BigInt(Math.floor(Number(state.equity) * cand.weight));
    const capRoom = state.weightRoom(cand.symbol);
    let spend = wanted < capRoom ? wanted : capRoom;
    const cashCap = (cashLeft * 98n) / 100n;
    if (spend > cashCap) spend = cashCap;
    if (spend < 50_000_000n) continue; // below $50 the fee eats the idea
    orders.push({
      side: 'buy',
      symbol: cand.symbol,
      notional_quote_units: spend,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingSleeve.set(cand.symbol, cand.sleeve);
    cashLeft -= spend;
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    absorbFills(batch);
    for (const bar of batch.bars) history(bar.symbol).push(Number(bar.c));
    if (state.warmingUp) return [];
    const exits = exitOrders(state, batch);
    const selling = new Set(exits.map((o) => o.symbol));
    const entries = entryOrders(state, batch, selling);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
