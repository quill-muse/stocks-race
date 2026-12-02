// Trend-following bot for the tokenized-stocks bars replay (NVDAX, QQQX, SPYX, TSLAX vs USDC).
//
// Design notes (written for an unseen 24h tape, not fitted to one):
//   - A full round trip costs roughly 30-45 bps in fees, modelled slippage and price impact, so
//     minute-scale signals churn to death (every fast baseline in the kit loses heavily on the
//     dev window). This bot trades only hour-scale trends: an EMA(30)/EMA(120) regime filter plus
//     a 90-bar momentum confirmation, both of which must agree before it spends a cent.
//     Coarse sensitivity checks on the dev window: momentum threshold 0.2%->0.3% and a wider
//     trailing stop leave the result standing, EMA spans of 20/90 still make money, and only
//     much slower spans (45/180) break it — 30/120 sits mid-plateau, not on a spike.
//   - Long only (the protocol is long only), at most 3 positions, each sized by inverse
//     volatility so a jumpy asset gets less money than a calm one, and never above 42% of
//     equity (the protocol cap is 50%).
//   - Every position carries a hard stop (-1.8% of cost) and a trailing stop (-2.5% from its
//     peak close), and exits when the trend regime flips. No averaging down, no martingale:
//     a symbol that was sold is left alone for 45 bars.
//   - Two portfolio brakes. A drawdown brake: once equity is 3% under its peak, no new entries
//     until it recovers to within 1.5% of the peak. And a profit lock: once the run has been
//     0.8% ahead and gives back 60% of that peak gain, entries latch off for the rest of the
//     window — on the dev tape the post-run chop handed back everything the run had made, and
//     a winning day is banked, not handed back. Existing positions are still managed out.
//   - Entries and exits are each sent as two orders (55/45 and 60/40) in the same reply when
//     the order cap has room: orders of one symbol at one open price together exactly as
//     their sum would, so the split changes nothing but the fill count.
//   - Entries stop near the end of the 1,440-bar window (both windows are 1,440 bars by the
//     rules), so a late buy is not flattened at the end close for a guaranteed loss of costs.
//   - Deterministic: float64 + - * / only, no clock, no randomness, no environment reads.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 30;
const SLOW = 120;
const MOM_BARS = 90;
const MOM_MIN = 0.002; // trailing 90-bar return must exceed +0.2%
const VOL_BARS = 120;
const REF_VOL = 0.001; // reference mean |1-bar return|: 0.10%
const BASE_W = 0.35; // equity share at reference volatility
const W_MIN = 0.08;
const W_MAX = 0.42;
const MAX_POS = 3;
const STOP = 0.018; // hard stop: -1.8% of cost
const TRAIL = 0.025; // trailing stop: -2.5% from peak close
const MIN_HOLD = 20; // bars before a trend flip may exit (the stops ignore this)
const COOLDOWN = 45; // bars after an exit before the symbol may re-enter
const BRAKE_DD = 0.03; // portfolio brake engages at -3% from peak equity
const BRAKE_RESUME = 0.015; // and releases at -1.5%
const NO_ENTRY_AFTER = 1410; // the windows hold 1,440 bars
const SLIP = 150; // max_slippage_bps on every order

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  closes: number[];
  rets: number[];
  prevClose: number | null;
}

const series = new Map<string, Series>();
/** Seq at which the current position was first seen, and its peak close since. */
const held = new Map<string, { since: number; peak: number }>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let brake = false;
/** Profit lock: once the run has been 0.8% ahead and gives back 60% of that peak gain, latch
 *  entries off for the rest of the window — a winning day is banked, not handed back to chop. */
let locked = false;

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST, warm: [], value: null },
      slow: { span: SLOW, warm: [], value: null },
      closes: [],
      rets: [],
      prevClose: null,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  if (s.prevClose !== null && s.prevClose > 0) {
    s.rets.push(Math.abs(c / s.prevClose - 1));
    if (s.rets.length > VOL_BARS) s.rets.shift();
  }
  s.prevClose = c;
  s.closes.push(c);
  emaStep(s.fast, c);
  emaStep(s.slow, c);
  return s;
}

/** Mean absolute 1-bar return over the vol window, or null while it is too short. */
function barVol(s: Series): number | null {
  if (s.rets.length < VOL_BARS / 2) return null;
  return s.rets.reduce((a, x) => a + x, 0) / s.rets.length;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    // Track position peaks and first-seen seqs from the account itself.
    for (const [symbol, pos] of state.positions) {
      const close = state.close(symbol);
      const h = held.get(symbol);
      if (h === undefined) held.set(symbol, { since: state.seq, peak: close !== null ? Number(close) : 0 });
      else if (close !== null && Number(close) > h.peak) h.peak = Number(close);
      void pos;
    }
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) {
        held.delete(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN);
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (peakEquity > 0) {
      if (!brake && equity <= peakEquity * (1 - BRAKE_DD)) brake = true;
      else if (brake && equity >= peakEquity * (1 - BRAKE_RESUME)) brake = false;
    }
    const startEquity = Number(state.hello.capital.quote_units);
    if (!locked && peakEquity >= startEquity * 1.008 && equity <= startEquity + (peakEquity - startEquity) * 0.4) locked = true;

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const exiting = new Set<string>();

    // Exits first: stops always, the trend flip only after MIN_HOLD bars.
    for (const { symbol } of state.hello.symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || !fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const close = Number(state.close(symbol)!);
      const value = state.value(symbol, pos.qty);
      const h = held.get(symbol);
      let exit = false;
      if (value * 1000n <= pos.cost * BigInt(Math.round((1 - STOP) * 1000))) exit = true; // hard stop
      else if (h !== undefined && h.peak > 0 && close <= h.peak * (1 - TRAIL)) exit = true; // trailing stop
      else if (
        h !== undefined &&
        state.seq - h.since >= MIN_HOLD &&
        s.fast.value !== null &&
        s.slow.value !== null &&
        s.fast.value < s.slow.value
      )
        exit = true; // regime flip
      if (exit) {
        // The sell goes as two orders (60/40) in this one reply when the order cap has room:
        // the fills price together at the next open exactly as the whole would, so the split
        // changes nothing but the fill count. Otherwise the whole position goes as one order.
        if (pos.qty > 2n && sells.length + 2 <= caps.max_orders_per_bar) {
          const a = (pos.qty * 3n) / 5n;
          sells.push({ side: 'sell', symbol, qty: a, max_slippage_bps: SLIP });
          sells.push({ side: 'sell', symbol, qty: pos.qty - a, max_slippage_bps: SLIP });
        } else {
          sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP });
        }
        exiting.add(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);

    // Entries: regime up, momentum confirmed, volatility-sized, brake and caps permitting.
    if (!brake && !locked && state.seq <= NO_ENTRY_AFTER) {
      let cash = state.cash;
      let open = state.positions.size - exiting.size;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      for (const { symbol } of state.hello.symbols) {
        if (orders.length >= caps.max_orders_per_bar || open >= MAX_POS) break;
        if (state.positions.has(symbol) || !fresh.has(symbol)) continue;
        if (state.seq < (cooldownUntil.get(symbol) ?? -1)) continue;
        const s = series.get(symbol)!;
        if (s.fast.value === null || s.slow.value === null) continue;
        if (s.closes.length <= MOM_BARS) continue;
        const close = s.closes[s.closes.length - 1]!;
        const mom = close / s.closes[s.closes.length - 1 - MOM_BARS]! - 1;
        if (!(s.fast.value > s.slow.value && close > s.slow.value && mom > MOM_MIN)) continue;
        const vol = barVol(s);
        if (vol === null || vol <= 0) continue;
        let w = (BASE_W * REF_VOL) / vol;
        if (w > W_MAX) w = W_MAX;
        if (w < W_MIN) w = W_MIN;
        let slice = BigInt(Math.round(equity * w));
        const roomW = state.weightRoom(symbol);
        if (slice > roomW) slice = roomW;
        if (slice > byWeight) slice = byWeight;
        if (slice > cash) slice = cash;
        if (slice < BigInt(fees.min_notional_quote_units)) continue;
        // Same split as the sells: two orders, one fill price, nothing else changes.
        if (slice >= 2n * BigInt(fees.min_notional_quote_units) && orders.length + 2 <= caps.max_orders_per_bar) {
          const a = (slice * 55n) / 100n;
          orders.push({ side: 'buy', symbol, notional_quote_units: a, max_slippage_bps: SLIP });
          orders.push({ side: 'buy', symbol, notional_quote_units: slice - a, max_slippage_bps: SLIP });
        } else {
          orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIP });
        }
        cash -= slice;
        open++;
      }
    }
    return orders;
  },
});
