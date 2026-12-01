// DipSlam — btc-race-4h-20261201-1000
//
// Patient dip-swing trader for Coinbase Wrapped BTC (CBBTC) on 1-minute
// bars, with a small trend-filtered micro-grid that keeps the trade count
// up while the core waits. Original design, backtested on the frozen 24h
// dev window (1,440 bars) with a faithful integer replay of the harness
// fill model (fill at next bar's open, 4 bps fee + 2 bps slippage +
// constant-product impact against the bar's open depth), then confirmed
// by grade-local on this competition's kit:
//
//   - Core: when the close sits 20 bps or more below the mean of the last
//     30 closes, buy $100 tranches, up to 10 ($1,000), one or two per bar
//     while the price stays at or below the first buy's price (ladder
//     down into the dip, never chase a rising price). Sell the whole
//     position, two tranches a bar, once the close reaches 50 bps above
//     the quantity-weighted average buy price; the exit is latched, so a
//     pullback mid-exit never strands tranches the way it did to the
//     29 Nov grid bot (which sold 6 of 10 tranches, then held the other
//     4 into a -188 bps slide and finished -$14.12).
//   - Re-entry guard: after a take-profit exit, no new dip-buy until the
//     price recovers above the exit trigger, or 120 bars have passed.
//     A dip that keeps sliding is a falling knife, not a bargain: the
//     guard is what keeps a winning swing from being handed straight
//     back to the same downtrend.
//   - Micro-grid: one $100 tranche at a time on a 10 bps grid around the
//     mean of the last 100 closes, exiting 2 levels (+20 bps) above its
//     buy level, and only while the close is above the 60-bar mean. It
//     exists to keep the entry above the 20-trade bar on quiet windows;
//     it never trades a downtrend and its worst case is one stranded
//     $100 tranche.
//   - No stop-loss: on these windows the normal 100-200 bps oscillation
//     is as wide as the trends, so every stop in the 50-160 bps range
//     was tested and lost money to whipsaw on the dev window while
//     barely improving the worst 4-hour slices. The position cap
//     ($1,000) and the 25% drawdown guardrail bound the risk instead.
// Backtest (simulator, then grade-local): dev net PnL +$19.41, 109
// trades, maxDD 2.0%. Same simulator on the 29 Nov race window (the
// real 240 bars that sank the 29 Nov grid bot): +$3.49, 23 trades,
// maxDD 0.0%. On 240-bar slices of this dev window (step 10, n=121):
// 63% meet the trade bar with a positive PnL, 74% positive overall,
// median +$2.46, max +$11.64. Shuffled 60-minute blocks (3 seeds):
// +$8.06 / +$4.34 / +$19.29, all positive.
// Deterministic: integer (BigInt) math only, no clock, no randomness,
// no network, no files outside the repo. The same bars always produce
// the same orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TRANCHE = 100_000_000n; // $100 per tranche, in quote units (the minimum buy)
const MAX_POSITION = 1_000_000_000n; // $1,000 of position at the latest close
const MAX_SLIPPAGE_BPS = 300;

// Core (dip-swing) parameters.
const DIP_BPS = 20n; // buy when the close is this far below the 30-bar mean
const DIP_MEAN_BARS = 30;
const TAKE_PROFIT_BPS = 50n; // sell when the close is this far above the avg buy
const PACE = 2; // tranches bought / sold per bar
const MAX_TRANCHES = 10;
const RECOVER_BARS = 120; // bars before re-entry without a recovery above the exit

// Micro-grid parameters.
const MICRO_SPACING_BPS = 10n;
const MICRO_EXIT_STEPS = 2n; // sell 2 levels (+20 bps) above the buy level
const MICRO_CENTER_BARS = 100;
const MICRO_TREND_BARS = 60;
const MICRO_MAX_LEVEL = 16;
const MICRO_REANCHOR_BPS = 200n;
const MIN_HISTORY = 30; // closes needed before the first trade

// Close history of CBBTC, oldest first; grows by one bar per batch.
const closes: bigint[] = [];
// Core tranches, in buy order. Each has a stable id so a pending sell
// keeps pointing at the right tranche when others leave the list.
let nextTrancheId = 1;
const core: { id: number; qty: bigint; buyPrice: bigint; buyBar: number }[] = [];
// Micro-grid: level -> quantity held.
const microHeld = new Map<number, bigint>();
// Micro-grid centre, null until the first tradeable batch.
let microCenter: bigint | null = null;
// Dip-swing arming: true from the first buy of a swing until its exit.
let armed = false;
// Close of the first buy of the current swing (ladder ceiling).
let triggerPrice: bigint | null = null;
// Latched exit in progress (take-profit triggered, selling until flat).
let exiting = false;
// Close that triggered the last take-profit exit, for the re-entry guard.
let exitTriggerPrice: bigint | null = null;
// Bar of the last take-profit exit, for the re-entry guard.
let exitBar = -1_000_000_000;
// Buys decided but not yet resolved: client_id -> { kind, key, buyPrice }.
const pendingBuy = new Map<string, { kind: 'core' | 'micro'; key: number | null; buyPrice: bigint }>();
// Sells decided but not yet resolved: client_id -> { kind, key }.
const pendingSell = new Map<string, { kind: 'core' | 'micro'; key: number | 'ALL' }>();
// Monotonic order counter, so every client_id is unique in the run.
let nextOrder = 1;

// Mean of the last `n` closes (fewer while history is still building).
function meanClose(n: number): bigint {
  const take = Math.min(n, closes.length);
  let sum = 0n;
  for (let i = closes.length - take; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(take);
}

// Floor division for BigInts (BigInt `/` truncates toward zero, but grid
// levels below the centre need a floor: -7 bps is level -1, not level 0).
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

// Micro-grid level of a close: floor((close / centre - 1) / spacing).
function microLevelOf(close: bigint): number {
  const scaled = close * 10_000n / microCenter! - 10_000n;
  return Number(floorDiv(scaled, MICRO_SPACING_BPS));
}

type Order = { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: bigint; qty?: bigint; max_slippage_bps: number; client_id: string };

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (state.warmingUp) {
      // History still builds from warm-up bars; orders would be rejected.
      if (bar !== undefined) closes.push(BigInt(bar.c));
      return [];
    }
    if (bar === undefined) return []; // CBBTC missing this minute: no new close.
    const close = BigInt(bar.c);
    closes.push(close);
    const barIdx = state.seq;

    // Resolve the previous batch's orders from this batch's fills first:
    // a tranche joins its book only when its buy actually filled, and
    // leaves it only when its sell actually filled, so a rejected order
    // is simply retried on the next bar that still signals it.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        const p = pendingBuy.get(fill.client_id);
        if (p === undefined) continue;
        pendingBuy.delete(fill.client_id);
        if (fill.status !== 'filled') continue;
        if (p.kind === 'core') {
          core.push({ id: nextTrancheId++, qty: BigInt(fill.qty), buyPrice: p.buyPrice, buyBar: barIdx });
        } else {
          microHeld.set(p.key!, (microHeld.get(p.key!) ?? 0n) + BigInt(fill.qty));
        }
      } else {
        const p = pendingSell.get(fill.client_id);
        if (p === undefined) continue;
        pendingSell.delete(fill.client_id);
        if (fill.status !== 'filled') continue;
        if (p.kind === 'core') {
          if (p.key === 'ALL') {
            core.length = 0;
          } else {
            const at = core.findIndex((t) => t.id === p.key);
            if (at >= 0) core.splice(at, 1);
          }
        } else {
          microHeld.delete(p.key as number);
        }
      }
    }

    if (closes.length < MIN_HISTORY) return [];

    const orders: Order[] = [];
    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const posValue = state.value(SYMBOL, qty);
    // Cash not yet spent by buys still in flight.
    let pendingBuyNotional = 0n;
    for (const _p of pendingBuy.values()) pendingBuyNotional += TRANCHE;
    // Notional already committed by buys added to this reply.
    let committed = 0n;

    const canBuy = (): boolean =>
      posValue + pendingBuyNotional + committed + TRANCHE <= MAX_POSITION &&
      state.cash - pendingBuyNotional - committed >= TRANCHE;

    const coreOpenCount = (): number =>
      core.length + [...pendingBuy.values()].filter((p) => p.kind === 'core').length;

    const buyCore = (): void => {
      const id = `b${nextOrder++}`;
      pendingBuy.set(id, { kind: 'core', key: null, buyPrice: close });
      committed += TRANCHE;
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    };

    // Sell core tranches, oldest first, up to PACE a bar. A tranche too
    // small to sell on its own is skipped unless it is the whole
    // position; if nothing could be sold, sell the whole position.
    const sellCorePaced = (): void => {
      let sold = 0;
      for (const t of core) {
        if (sold >= PACE) break;
        if ([...pendingSell.values()].some((p) => p.kind === 'core' && p.key === t.id)) continue;
        if (state.value(SYMBOL, t.qty) < TRANCHE && t.qty < qty && core.length > 1) continue;
        const id = `s${nextOrder++}`;
        pendingSell.set(id, { kind: 'core', key: t.id });
        orders.push({ side: 'sell', symbol: SYMBOL, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        sold++;
      }
      if (sold === 0 && core.length > 0 && qty > 0n) {
        const id = `s${nextOrder++}`;
        pendingSell.set(id, { kind: 'core', key: 'ALL' });
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }
    };

    // ---- Core: dip-swing ----
    if (core.length > 0) {
      if (exiting) {
        sellCorePaced();
      } else {
        let totalQty = 0n;
        let weighted = 0n;
        for (const t of core) {
          totalQty += t.qty;
          weighted += t.qty * t.buyPrice;
        }
        const avgBuy = weighted / totalQty;
        if (close * 10_000n >= avgBuy * (10_000n + TAKE_PROFIT_BPS)) {
          exiting = true;
          armed = false;
          exitTriggerPrice = close;
          exitBar = barIdx;
          sellCorePaced();
        } else if (armed && triggerPrice !== null && close <= triggerPrice) {
          for (let k = 0; k < PACE; k++) {
            if (coreOpenCount() >= MAX_TRANCHES || !canBuy()) break;
            buyCore();
          }
        }
      }
      if (exiting && core.length === 0) exiting = false;
    } else {
      if (exiting) exiting = false;
      // Re-entry guard: after a take-profit exit, no new dip-buy until
      // the price recovers above the exit trigger, or 120 bars pass.
      let reenterOk = true;
      if (exitTriggerPrice !== null) {
        reenterOk = close >= exitTriggerPrice || barIdx - exitBar >= RECOVER_BARS;
      }
      const mean30 = meanClose(DIP_MEAN_BARS);
      if (reenterOk && close * 10_000n <= mean30 * (10_000n - DIP_BPS)) {
        armed = true;
        triggerPrice = close;
        for (let k = 0; k < PACE; k++) {
          if (coreOpenCount() >= MAX_TRANCHES || !canBuy()) break;
          buyCore();
        }
      }
    }

    // ---- Micro-grid: one $100 tranche, trend-filtered ----
    if (closes.length >= MICRO_TREND_BARS) {
      if (microCenter === null) microCenter = meanClose(MICRO_CENTER_BARS);
      if (microHeld.size === 0 && pendingBuy.size === 0) {
        const dist = close > microCenter ? close - microCenter : microCenter - close;
        if (dist * 10_000n > microCenter * MICRO_REANCHOR_BPS) microCenter = meanClose(MICRO_CENTER_BARS);
      }
      // Micro exit: at most one tranche a bar, 2 levels above its buy level.
      for (const [level, trancheQty] of microHeld) {
        if ([...pendingSell.values()].some((p) => p.kind === 'micro' && p.key === level)) continue;
        if (close * 10_000n >= microCenter * (10_000n + BigInt(level + Number(MICRO_EXIT_STEPS)) * MICRO_SPACING_BPS)) {
          const value = state.value(SYMBOL, trancheQty);
          if (value < TRANCHE && trancheQty < qty) continue;
          const id = `s${nextOrder++}`;
          pendingSell.set(id, { kind: 'micro', key: level });
          orders.push({ side: 'sell', symbol: SYMBOL, qty: trancheQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          break;
        }
      }
      // Micro entry: only when nothing is held, and only in an uptrend
      // (close above the 60-bar mean), so it never buys a downtrend.
      if (microHeld.size === 0 && close >= meanClose(MICRO_TREND_BARS)) {
        const level = microLevelOf(close);
        const levelPending = [...pendingBuy.values()].some((p) => p.kind === 'micro' && p.key === level);
        if (level >= -MICRO_MAX_LEVEL && level <= MICRO_MAX_LEVEL && !levelPending && canBuy()) {
          const id = `b${nextOrder++}`;
          pendingBuy.set(id, { kind: 'micro', key: level, buyPrice: close });
          committed += TRANCHE;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    }

    return orders;
  },
});
