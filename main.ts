// Hourly Solana trend basket (make.fun u-anhtan7d123-hourly-solana-trading-3554cf3e).
//
// Deterministic, long-only, no clock/random/network. Design goal: stay close to buy-and-hold
// exposure when the tape rises, but step aside name-by-name when it falls, so the 72-hour final
// window can beat the equal-weight buy-and-hold baseline in either regime.
//
//   - Bar 0 (first tradable): buy every priced symbol at 12% of equity (84% gross on 7 names).
//   - Every bar: hard stop — sell a position worth < 94% of its cost; trend exit — sell when
//     close is > 0.3% below its EMA(24) and the trailing 12-bar return is negative.
//     A stopped/exited symbol cools down for 6 bars. No buys on a bar with a sell, so sale
//     proceeds (which land at the next open) are never double-spent.
//   - Every 12 bars: top up the strongest uptrend names (close > EMA(24) by > 0.3%, positive
//     12-bar return, ranked by that return, at most 4) toward 22% of equity each, only when
//     the gap exceeds 2% of equity, so churn and fees stay low.
//   - Guardrail: from bar 36, if fewer than 10 orders have been sent, a 2.5%-of-equity top-up
//     of the strongest candidate (or largest holding) keeps the >= 8-trade minimum reachable.
//   - Buys are capped by cash, the harness weight room, and a pool-impact check (skip if the
//     modelled impact exceeds 75 bps). Slippage caps: 100 bps buys, 250 bps sells (exit first).
//
// Orders decided on bar k fill at bar k+1's open per agent-fun/bars-replay/v1; the replay
// flattens everything at the end. See STRATEGY.md for dev-window numbers and risks.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_WEIGHT = 0.12; // per symbol on the first tradable bar
const TARGET_WEIGHT = 0.22; // top-up target per strong name (harness cap is 25%)
const TOP_N = 4;
const EMA_BARS = 24;
const RET_BARS = 12;
const BUFFER = 0.003; // 0.3% EMA buffer against whipsaw
const HARD_STOP = 0.94; // sell below 94% of cost
const COOLDOWN_BARS = 6;
const REBALANCE_BARS = 12;
const MIN_GAP = 0.02; // only trade gaps above 2% of equity
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 250;
const MAX_IMPACT_BPS = 75n;

/** Close history per symbol (raw price units as float; only ratios are used). */
const history = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let firstTradableSeq = -1;
let ordersSent = 0;

interface Signal {
  symbol: string;
  emaGap: number; // close / EMA(24) - 1
  ret: number; // trailing RET_BARS return
}

function signal(symbol: string): Signal | null {
  const h = history.get(symbol);
  if (h === undefined || h.length === 0) return null;
  const alpha = 2 / (EMA_BARS + 1);
  let ema = h[0]!;
  for (let i = 1; i < h.length; i++) ema = alpha * h[i]! + (1 - alpha) * ema;
  const close = h[h.length - 1]!;
  // Defensive: a malformed close must never poison the EMA into NaN, which would
  // silently disable both trend exits and top-up candidates for that symbol.
  if (!Number.isFinite(ema) || ema <= 0 || !Number.isFinite(close) || close <= 0) return null;
  const base = h.length > RET_BARS ? h[h.length - 1 - RET_BARS]! : 0;
  const ret = base > 0 && Number.isFinite(base) ? close / base - 1 : 0;
  return { symbol, emaGap: close / ema - 1, ret: Number.isFinite(ret) ? ret : 0 };
}

/** Buy `want` quote units of symbol, capped by cash left, weight room, impact and min notional. */
function buyOrder(state: BarsState, symbol: string, want: bigint, cashLeft: bigint): OrderInput | null {
  let amount = want;
  if (amount > cashLeft) amount = cashLeft;
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  if (amount <= 0n || amount < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  const impact = state.impactBps(symbol, amount);
  if (impact !== null && impact > MAX_IMPACT_BPS) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const close = Number(bar.c);
      if (!Number.isFinite(close) || close <= 0) continue; // ignore malformed closes
      const h = history.get(bar.symbol) ?? [];
      h.push(close);
      history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    if (firstTradableSeq < 0) firstTradableSeq = batch.seq;
    const rel = batch.seq - firstTradableSeq;
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    if (rel === 0) {
      const want = BigInt(Math.floor(Number(state.equity) * INIT_WEIGHT));
      for (const { symbol } of state.hello.symbols) {
        if (state.close(symbol) === null) continue;
        const order = buyOrder(state, symbol, want, cashLeft);
        if (order !== null && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    // Exits first, every bar: hard stop or trend break.
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      const sig = signal(symbol);
      const stopped = value * 100n < held.cost * BigInt(Math.round(HARD_STOP * 100));
      const trendBreak = sig !== null && sig.emaGap < -BUFFER && sig.ret < 0;
      if (stopped || trendBreak) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, rel + COOLDOWN_BARS);
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    if (rel % REBALANCE_BARS !== 0) return [];

    // Rank uptrend candidates by trailing return; top the strongest toward TARGET_WEIGHT.
    const candidates = state.hello.symbols
      .map(({ symbol }) => signal(symbol))
      .filter(
        (s): s is Signal =>
          s !== null && s.emaGap > BUFFER && s.ret > 0 && (cooldownUntil.get(s.symbol) ?? -1) <= rel,
      )
      .sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));

    const equity = Number(state.equity);
    for (const cand of candidates.slice(0, TOP_N)) {
      const held = state.positions.get(cand.symbol);
      const current = held === undefined ? 0 : Number(state.value(cand.symbol, held.qty));
      const gap = TARGET_WEIGHT * equity - current;
      if (gap <= MIN_GAP * equity) continue;
      const order = buyOrder(state, cand.symbol, BigInt(Math.floor(gap)), cashLeft);
      if (order !== null && order.side === 'buy') {
        orders.push(order);
        cashLeft -= BigInt(order.notional_quote_units);
      }
    }

    // Minimum-trades guardrail: never drift into the last stretch under 10 sent orders.
    if (orders.length === 0 && rel >= 36 && ordersSent < 10) {
      const fallback =
        candidates[0]?.symbol ??
        [...state.positions.keys()].sort()[0] ??
        state.hello.symbols.find(({ symbol }) => state.close(symbol) !== null)?.symbol;
      if (fallback !== undefined) {
        const order = buyOrder(state, fallback, BigInt(Math.floor(equity * 0.025)), cashLeft);
        if (order !== null) orders.push(order);
      }
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
