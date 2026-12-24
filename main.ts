// Cross-asset momentum rotation for hourly Solana bars (agent-fun/bars-replay/v1).
//
// The scored window is only 72 hourly bars with no warm-up history guaranteed, so the bot
// cannot wait for a long lookback before it owns anything, and it cannot trust a short one
// either: rotating on 4-6 bars of history is mostly churn. The compromise, chosen on the
// kit's dev window and on rolling 72-bar slices of it (not fitted bar by bar):
//
//   1. First tradable bar: deploy 40% of the capital evenly across the whole universe and
//      keep the rest in cash. This tracks buy-and-hold's early exposure at reduced size
//      instead of betting the first day on noise.
//   2. Once 24 bars of closes exist, and every 12 bars after that, rank every asset by
//      risk-adjusted momentum: the mean log return over 6/12/24-bar lookbacks divided by
//      its trailing 24-bar hourly volatility (floored, so a quiet asset cannot win on a
//      tiny denominator alone).
//   3. Hold only the top 3 assets whose score is positive, sized inversely to volatility
//      and capped at the venue's max weight. Total deployment scales with breadth: the
//      fraction of the universe with a positive score maps deployment from 40% (one asset
//      barely positive) to 100% (everything rising). If nothing scores positive, the
//      target is all cash — in a broad sell-off, not losing is the trade.
//   4. A sell's proceeds never fund a buy in the same reply, so a rotation that needs
//      sells sends them first and the buys on the next bar, with the cash actually in.
//      Rotations that only add exposure buy immediately.
//
// Everything is a pure function of the bars received: no clock, no environment, no
// randomness, stable tie-breaking by symbol name. Two runs produce identical replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Fraction of equity deployed evenly across the universe on the first tradable bar. */
const INITIAL_DEPLOY = 0.4;
/** Bars of history required before the first rotation (the longest lookback plus one). */
const HISTORY_BARS = 25;
/** Momentum lookbacks in bars, averaged. */
const LOOKBACKS = [6, 12, 24];
/** Bars between rotations once history exists. Twelve, not six: at a 6-bar cadence the
 *  dev window's rotations mostly paid fees and impact to chase noise (57 trades and a
 *  worse net PnL than buy-and-hold); at 12 bars the same rule kept its edge. */
const ROTATE_EVERY = 12;
/** Most assets held after a rotation: fewer than half the universe, so it truly rotates. */
const TOP_N = 3;
/** Deployment floor when breadth is minimal but at least one asset scores positive. */
const DEPLOY_FLOOR = 0.4;
/** Volatility floor in the score denominator (hourly log-return units). */
const VOL_FLOOR = 0.002;
/** Volatility offset in inverse-volatility sizing. */
const SIZE_VOL_OFFSET = 0.003;
/** Wide enough that an ordinary hourly jump does not reject the order, not unlimited. */
const MAX_SLIPPAGE_BPS = 1_000;

/** Close history per symbol, oldest first, as plain numbers (ratios are what matter). */
const closes = new Map<string, number[]>();
/** Whether the initial even deployment has been sent. */
let deployed = false;
/** Target weights waiting for sell proceeds to land before their buys go out. */
let pendingBuys: Map<string, number> | null = null;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    if (close === null) continue;
    const list = closes.get(symbol) ?? [];
    list.push(Number(close));
    closes.set(symbol, list);
  }
}

function historyLength(state: BarsState): number {
  let longest = 0;
  for (const { symbol } of state.hello.symbols) {
    longest = Math.max(longest, closes.get(symbol)?.length ?? 0);
  }
  return longest;
}

/** Trailing hourly volatility: root-mean-square log return over the last 24 bars. */
function volatility(list: number[]): number {
  const from = Math.max(1, list.length - 24);
  let sum = 0;
  let count = 0;
  for (let i = from; i < list.length; i++) {
    const r = Math.log(list[i] / list[i - 1]);
    sum += r * r;
    count++;
  }
  return count === 0 ? 0.01 : Math.sqrt(sum / count);
}

/** Risk-adjusted momentum score, or null without enough history. */
function score(list: number[]): number | null {
  if (list.length < HISTORY_BARS) return null;
  const last = list[list.length - 1];
  let total = 0;
  for (const lookback of LOOKBACKS) total += Math.log(last / list[list.length - 1 - lookback]);
  return total / LOOKBACKS.length / (volatility(list) + VOL_FLOOR);
}

/**
 * Rotation target: symbol -> fraction of equity. Only positive-score assets, top TOP_N,
 * inverse-volatility sized, each capped at the venue weight cap, total deployment scaled
 * by breadth. An empty map means all cash.
 */
function rotationTarget(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number; vol: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const list = closes.get(symbol);
    if (!list) continue;
    const s = score(list);
    if (s !== null) scored.push({ symbol, score: s, vol: volatility(list) });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const chosen = scored.filter((x) => x.score > 0).slice(0, TOP_N);
  const target = new Map<string, number>();
  if (chosen.length === 0) return target;
  const breadth = scored.filter((x) => x.score > 0).length / Math.max(1, scored.length);
  const deploy = DEPLOY_FLOOR + (1 - DEPLOY_FLOOR) * breadth;
  const weightCap = state.hello.caps.max_weight_bps / 10_000;
  let inverseTotal = 0;
  for (const x of chosen) inverseTotal += 1 / (x.vol + SIZE_VOL_OFFSET);
  for (const x of chosen) {
    target.set(x.symbol, Math.min(weightCap, (deploy * (1 / (x.vol + SIZE_VOL_OFFSET))) / inverseTotal));
  }
  return target;
}

/** Current position value per symbol, in quote units as a number. */
function positionValues(state: BarsState): Map<string, number> {
  const values = new Map<string, number>();
  for (const [symbol, position] of state.positions) {
    values.set(symbol, Number(state.value(symbol, position.qty)));
  }
  return values;
}

/** Sell orders trimming every position down to its target value (zero if untargeted). */
function sellsToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const values = positionValues(state);
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const value = values.get(symbol) ?? 0;
    const wanted = (target.get(symbol) ?? 0) * equity;
    if (value <= wanted || value <= 0) continue;
    const excessFraction = Math.min(1, (value - wanted) / value);
    const qty = excessFraction >= 0.999 ? position.qty : BigInt(Math.floor(Number(position.qty) * excessFraction));
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy orders lifting targeted symbols up to their target value, bounded by cash and caps. */
function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const values = positionValues(state);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of [...target.keys()].sort()) {
    const wanted = (target.get(symbol) ?? 0) * equity;
    const shortfall = wanted - (values.get(symbol) ?? 0);
    if (shortfall <= 0 || state.close(symbol) === null) continue;
    let amount = BigInt(Math.floor(shortfall));
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return orders;
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];

    // Buys deferred from last bar's rotation: the sell proceeds are in cash now.
    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buysToward(state, target);
    }

    const history = historyLength(state);
    const rotationBar = history >= HISTORY_BARS && (history - HISTORY_BARS) % ROTATE_EVERY === 0;
    if (rotationBar) {
      deployed = true;
      const target = rotationTarget(state);
      const sells = sellsToward(state, target);
      if (sells.length > 0) {
        pendingBuys = target;
        return sells;
      }
      return buysToward(state, target);
    }

    if (!deployed) {
      deployed = true;
      const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (symbols.length === 0) return [];
      const target = new Map(symbols.map((s) => [s, INITIAL_DEPLOY / symbols.length]));
      return buysToward(state, target);
    }
    return [];
  },
});
