// solana-hourly-momentum: a deterministic hourly-bar trading bot for the
// agent-fun/bars-replay/v1 protocol. It speaks the line protocol directly on
// stdin/stdout (hello -> batch/reply -> done) using only node:readline.
//
// Idea: start from a diversified equal-weight basket at moderate exposure,
// let a day of hourly bars accumulate, then rotate every 18 bars toward the
// symbols with the strongest risk-adjusted momentum while scaling total
// exposure down when the whole universe is trending down (cash is a
// position). The first version rebalanced constantly and paid the 10 bps fee
// plus 5 bps modelled slippage away in churn (141 trades on the dev window);
// this version trades rarely: an 18-bar cadence, a wide no-trade band,
// per-symbol cooldowns, and smoothed targets, so only persistent trends move
// money. A catastrophe stop (value below 85% of cost) guards the drawdown
// limit without whipsawing ordinary pullbacks. Everything is a pure function
// of the bars seen so far: no clock, no randomness, no network, no
// environment reads, so two replays produce byte-identical replies.

import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
}

interface Held {
  qty: bigint;
  cost: bigint;
}

// ---- strategy constants (fractions of equity unless noted) ----
const START_EXPOSURE = 0.6; // equal-weight basket on the first tradable bar
const BASE_EXPOSURE = 0.9; // exposure when the universe trend is flat
const REGIME_K = 6; // exposure shift per unit of median 12h log return
const MAX_EXPOSURE = 0.95;
const MIN_EXPOSURE = 0.08; // keep a toe in even in a broad downtrend
const MAX_WEIGHT = 0.23; // under the 25% cap, leaving room for drift
const BAND = 0.06; // ignore target deviations smaller than this
const REBALANCE_EVERY = 18; // bars between rotations (first at bar 18)
const COOLDOWN_BARS = 12; // minimum bars between trades in one symbol
const SMOOTHING = 0.7; // weight on the fresh target vs the previous one
const SOFTMAX_TAU = 2.5; // higher = weights closer to equal among picks
const STOP_LOSS = 0.85; // catastrophe exit only: value < 85% of cost
const SLIPPAGE_CAP_BPS = 400;
const MIN_TRADE_FRAC = 0.004;

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let minNotional = 1_000_000n;
let maxOrders = 16;
let warmupBars = 0;

const closes = new Map<string, number[]>(); // log-close history per symbol
const lastTradeBar = new Map<string, number>();
let cash = 0n;
let equity = 0n;
let held = new Map<string, Held>();
let orderSeq = 0;
let deployed = false;
let tradableBars = 0; // batches answered outside any warm-up
let smoothedTargets: Map<string, number> | null = null;

function logClose(symbol: string): number | null {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : null;
}

/** Log return over the last `hours` bars (or since the first bar, if shorter). */
function momentum(symbol: string, hours: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length < 2) return null;
  const back = Math.min(hours, h.length - 1);
  return h[h.length - 1]! - h[h.length - 1 - back]!;
}

/** Hourly volatility estimate from log returns, floored to avoid blow-ups. */
function volatility(symbol: string): number {
  const h = closes.get(symbol);
  if (!h || h.length < 3) return 0.01;
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) rets.push(h[i]! - h[i - 1]!);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(0.003, Math.sqrt(variance));
}

/**
 * Risk-adjusted momentum score: fast and slow log returns, each scaled by
 * sqrt(horizon) and by the symbol's own volatility, so a quiet steady climb
 * outranks a noisy spike of the same size.
 */
function score(symbol: string): number | null {
  const fast = momentum(symbol, 12);
  const slow = momentum(symbol, 24);
  if (fast === null || slow === null) return null;
  const vol = volatility(symbol);
  return (0.4 * fast) / Math.sqrt(12) / vol + (0.6 * slow) / Math.sqrt(24) / vol;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Current position value in quote units (float; decisions only). */
function positionValue(info: SymbolInfo): number {
  const pos = held.get(info.symbol);
  const lc = logClose(info.symbol);
  if (!pos || pos.qty === 0n || lc === null) return 0;
  const price = Math.exp(lc) / 10 ** info.priceScale;
  return (Number(pos.qty) / 10 ** info.qtyScale) * price * 10 ** quoteScale;
}

/**
 * Target weights for this bar. Exposure follows the universe-wide median
 * 12h momentum (broad uptrend: nearly fully invested; broad downtrend:
 * mostly cash). Within the invested part, weight concentrates on positive
 * scores via a softmax, capped per symbol.
 */
function targetWeights(priced: SymbolInfo[]): Map<string, number> {
  const targets = new Map<string, number>();
  const med = median(
    priced.map((s) => momentum(s.symbol, 12)).filter((m): m is number => m !== null),
  );
  const exposure = Math.min(MAX_EXPOSURE, Math.max(MIN_EXPOSURE, BASE_EXPOSURE + REGIME_K * med));

  const scored = priced
    .map((s) => ({ symbol: s.symbol, value: score(s.symbol) }))
    .filter((x): x is { symbol: string; value: number } => x.value !== null)
    .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));

  const positive = scored.filter((x) => x.value > 0);
  const picks = positive.length > 0 ? positive : scored.slice(0, 2);
  if (picks.length === 0) return targets;

  let remaining = exposure;
  let pool = picks.map((x) => ({ symbol: x.symbol, raw: Math.exp(x.value / SOFTMAX_TAU) }));
  // Water-filling: assign proportionally, pin anything over the cap, repeat.
  while (pool.length > 0 && remaining > 1e-9) {
    const totalRaw = pool.reduce((a, x) => a + x.raw, 0);
    const over = pool.filter((x) => (remaining * x.raw) / totalRaw > MAX_WEIGHT);
    if (over.length === 0) {
      for (const x of pool) targets.set(x.symbol, (remaining * x.raw) / totalRaw);
      break;
    }
    for (const x of over) {
      targets.set(x.symbol, MAX_WEIGHT);
      remaining -= MAX_WEIGHT;
    }
    pool = pool.filter((x) => !over.includes(x));
  }
  return targets;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function decide(seq: number, present: Set<string>): Order[] {
  const orders: Order[] = [];
  const priced = symbols.filter((s) => present.has(s.symbol) && logClose(s.symbol) !== null);
  if (priced.length === 0 || equity === 0n) return orders;
  const equityNum = Number(equity);
  const minTrade = Math.max(Number(minNotional), MIN_TRADE_FRAC * equityNum);

  // First tradable bar: diversified equal-weight basket.
  if (!deployed) {
    deployed = true;
    const each = Math.floor((START_EXPOSURE * equityNum) / priced.length);
    let budget = cash;
    for (const info of priced) {
      const spend = BigInt(Math.min(each, Number(budget)));
      if (spend < minNotional) continue;
      budget -= spend;
      orders.push({
        side: 'buy',
        client_id: nextId(),
        symbol: info.symbol,
        notional_quote_units: spend.toString(),
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      });
      lastTradeBar.set(info.symbol, seq);
    }
    return orders.slice(0, maxOrders);
  }

  // Rotations happen on a fixed cadence; between them only the catastrophe
  // stop may trade. Targets are smoothed toward the previous rotation's so a
  // one-bar score flip cannot whipsaw the book.
  const rotationBar = tradableBars > 0 && tradableBars % REBALANCE_EVERY === 0;
  let targets = smoothedTargets ?? new Map<string, number>();
  if (rotationBar) {
    const fresh = targetWeights(priced);
    const blended = new Map<string, number>();
    for (const info of symbols) {
      const next = fresh.get(info.symbol) ?? 0;
      const prev = smoothedTargets?.get(info.symbol) ?? next;
      blended.set(info.symbol, SMOOTHING * next + (1 - SMOOTHING) * prev);
    }
    smoothedTargets = blended;
    targets = blended;
  }
  let cashLeft = cash;

  for (const info of priced) {
    if (orders.length >= maxOrders) break;
    const pos = held.get(info.symbol);
    const value = positionValue(info);
    const weight = value / equityNum;
    const target = targets.get(info.symbol) ?? 0;
    const cooled = seq - (lastTradeBar.get(info.symbol) ?? -COOLDOWN_BARS) >= COOLDOWN_BARS;

    // Hard stop first: it ignores the cooldown.
    if (pos && pos.qty > 0n && value > 0 && value < STOP_LOSS * Number(pos.cost)) {
      orders.push({
        side: 'sell',
        client_id: nextId(),
        symbol: info.symbol,
        qty: pos.qty.toString(),
        max_slippage_bps: SLIPPAGE_CAP_BPS,
      });
      lastTradeBar.set(info.symbol, seq);
      continue;
    }
    if (!rotationBar) continue;
    if (!cooled || Math.abs(weight - target) < BAND) continue;

    if (weight > target && pos && pos.qty > 0n) {
      // Sell the overweight fraction of the position.
      const frac = Math.min(1, (weight - target) / weight);
      const qty = BigInt(Math.floor(Number(pos.qty) * frac));
      if (qty > 0n && value * frac >= minTrade) {
        orders.push({
          side: 'sell',
          client_id: nextId(),
          symbol: info.symbol,
          qty: qty.toString(),
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        });
        lastTradeBar.set(info.symbol, seq);
      }
    } else if (target > weight) {
      // Buys can only spend cash already on hand (sell proceeds land later).
      const want = (target - weight) * equityNum;
      const spend = BigInt(Math.floor(Math.min(want, Number(cashLeft))));
      if (spend >= minNotional && Number(spend) >= minTrade) {
        cashLeft -= spend;
        orders.push({
          side: 'buy',
          client_id: nextId(),
          symbol: info.symbol,
          notional_quote_units: spend.toString(),
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        });
        lastTradeBar.set(info.symbol, seq);
      }
    }
  }
  return orders;
}

function applyAccount(account: Json): void {
  cash = BigInt(account.cash_quote_units as string);
  equity = BigInt(account.equity_quote_units as string);
  held = new Map();
  for (const p of account.positions as Json[]) {
    held.set(p.symbol as string, {
      qty: BigInt(p.qty as string),
      cost: BigInt(p.cost_quote_units as string),
    });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Json;
  if (msg.type === 'hello') {
    symbols = (msg.symbols as Json[]).map((s) => ({
      symbol: s.symbol as string,
      priceScale: s.price_scale as number,
      qtyScale: s.qty_scale as number,
    }));
    const capital = msg.capital as Json;
    quoteScale = capital.quote_scale as number;
    equity = BigInt(capital.quote_units as string);
    cash = equity;
    const fees = msg.fees as Json;
    minNotional = BigInt(fees.min_notional_quote_units as string);
    maxOrders = (msg.caps as Json).max_orders_per_bar as number;
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    const present = new Set<string>();
    for (const bar of msg.bars as Json[]) {
      const symbol = bar.symbol as string;
      const close = Number(bar.c as string);
      if (!Number.isFinite(close) || close <= 0) continue;
      present.add(symbol);
      const history = closes.get(symbol) ?? [];
      history.push(Math.log(close));
      closes.set(symbol, history);
    }
    applyAccount(msg.account as Json);
    let orders: Order[] = [];
    if (seq >= warmupBars) {
      orders = decide(seq, present);
      tradableBars += 1;
    }
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
