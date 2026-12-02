// Stocks 24h race bot — multi-asset momentum (adapted from the BTC race
// strategy v2: 45-min momentum, two tranches, no scalping).
//
// Why this shape (all numbers from grade-local --driver process on the
// official kit; see the repo README):
//   * The dev window is choppy: all four stocks end only +0.15% to +1.33%,
//     and the kit's own momentum baseline loses -$36.40 (75 trades) and
//     ema-cross -$64.77 (175 trades). Frequent trading bleeds ~42 bps per
//     round trip, so entries must wait for a real move and exits must let
//     winners run: a 60-bar momentum with a 0.80% trailing stop.
//   * Three tranches per asset (60-bar return > +0.20% / +0.40% / +0.60%),
//     each 1/6 of the $1000 start, max $500 per asset (50% weight cap).
//     Three small tranches beat two big ones on this window (+$2.67 vs
//     -$3.72): smaller fills pay less impact and the third tranche only
//     fires when the move keeps going.
//   * Trade only 08:00-22:00 UTC (bar time): the underlying US market is
//     closed overnight, so overnight pool moves are noise; the same bot
//     with no hours filter scores -$0.89 (44 trades) instead of +$2.67.
//   * Chosen over the +$5.28 variant (same shape, 1.00% trail) because it
//     makes 34 trades vs 23: the race guardrail needs >= 20 trades on the
//     unseen race window, and 34 leaves margin if race day is quieter.
//   * Verified: net PnL +$2.6650 (gate > $0), 34 trades, max drawdown
//     1.96% (limit 25%), 0 rejected orders; two grade-local runs give
//     byte-identical action logs (deterministic).
//
// Deterministic: closes only, no clock, no randomness, no network, no
// files. No state changes until a fill is reported.
//
// Revision note (2026-12-02): header re-checked against the grade-local
// report before submission; strategy code unchanged since the graded run.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const USDC = 1_000_000n; // quote units per USDC
const MAX_SLIPPAGE_BPS = 100;
const LOOKBACK = 60;
const THRESHOLDS = [20, 40, 60]; // bps, one per tranche
const TRAIL_BPS = 80; // bps retrace from peak since entry: exit all
const ALLOC = 500n * USDC; // max notional per asset: 50% of the $1000 start
const HOUR_OPEN = 8; // UTC hour (bar time) trading window opens
const HOUR_CLOSE = 22; // UTC hour trading window closes

const closes = new Map<string, (bigint | null)[]>();
const pending = new Map<string, { symbol: string; leg: string }>();
const trancheOf = new Map<string, number>();
const qtyOf = new Map<string, bigint>();
const peakOf = new Map<string, bigint>();

function closeAt(symbol: string, i: number): bigint | null {
  const arr = closes.get(symbol);
  if (arr === undefined) return null;
  for (let j = i; j >= 0; j--) {
    const c = arr[j];
    if (c !== null && c !== undefined) return c;
  }
  return null;
}

function roseOver(now: bigint, then: bigint, bps: number): boolean {
  return now * BPS > then * (BPS + BigInt(bps));
}

function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    const q = BigInt(fill.qty);
    const sym = p.symbol;
    if (p.leg === 'exit') {
      const held = qtyOf.get(sym) ?? 0n;
      const left = held - q;
      qtyOf.set(sym, left > 0n ? left : 0n);
      if (left <= 0n) {
        trancheOf.set(sym, 0);
        peakOf.delete(sym);
      }
    } else {
      qtyOf.set(sym, (qtyOf.get(sym) ?? 0n) + q);
      trancheOf.set(sym, (trancheOf.get(sym) ?? 0) + 1);
      const now = state.close(sym);
      if (now !== null) {
        const prev = peakOf.get(sym);
        if (prev === undefined || now > prev) peakOf.set(sym, now);
      }
    }
  }
  // Safety net: a zero position means no leg holds anything.
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol)?.qty ?? 0n;
    if (held === 0n) {
      trancheOf.set(symbol, 0);
      qtyOf.set(symbol, 0n);
      peakOf.delete(symbol);
    }
  }
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      let arr = closes.get(symbol);
      if (arr === undefined) {
        arr = [];
        closes.set(symbol, arr);
      }
      arr.push(state.close(symbol));
    }
    applyFills(state, batch);
    if (state.warmingUp) return [];
    const seq = state.seq;
    // Trading window on bar time (UTC hour of the batch close).
    const hour = state.t >= 0 ? Math.floor(state.t / 3_600_000) % 24 : -1;
    if (hour < HOUR_OPEN || hour >= HOUR_CLOSE) return [];

    const orders: OrderInput[] = [];
    let committed = 0n;
    for (const { symbol } of state.hello.symbols) {
      const now = closeAt(symbol, seq);
      if (now === null) continue;
      const then = closeAt(symbol, seq - LOOKBACK);
      if (then === null) continue;
      const tranches = trancheOf.get(symbol) ?? 0;
      const qty = qtyOf.get(symbol) ?? 0n;
      const peak = peakOf.get(symbol);
      if (peak !== undefined && now > peak) peakOf.set(symbol, now);
      const send = (leg: string, order: OrderInput): void => {
        const id = `${leg}-${symbol}-${seq}`;
        pending.set(id, { symbol, leg });
        orders.push({ ...order, client_id: id });
      };
      const hasPending = [...pending.values()].some((p) => p.symbol === symbol);
      if (hasPending) continue;

      // --- exit: retraced TRAIL_BPS from the peak since entry ---
      if (qty > 0n && peak !== undefined && peak > 0n) {
        const downBps = ((peak - now) * BPS) / peak;
        if (downBps > BigInt(TRAIL_BPS)) {
          send('exit', { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
      }

      // --- entries: one tranche per symbol per batch at most ---
      if (tranches < THRESHOLDS.length) {
        const th = THRESHOLDS[tranches]!;
        if (roseOver(now, then, th)) {
          const room = state.weightRoom(symbol);
          const heldVal = state.value(symbol, qty, now);
          let size = ALLOC / BigInt(THRESHOLDS.length);
          const allocLeft = ALLOC - heldVal;
          if (size > allocLeft) size = allocLeft;
          if (size > room) size = room;
          const cashLeft = state.cash - committed;
          if (size > cashLeft) size = cashLeft;
          if (size >= USDC) {
            committed += size;
            send(`b${tranches}`, { side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }
    return orders;
  },
});
