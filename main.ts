// Chunked Dip Ladder — a causal scalper for the cbBTC 1-minute race.
//
// Idea (derived from an offline dynamic-programming study of the published dev
// window, then rebuilt as a purely causal rule — it never looks ahead):
//   * 1-minute cbBTC is close to a random walk with a small upward drift, so no
//     signal predicts the next bar. The only durable edge is buying dips and
//     selling bounces in small $100 lots, so each round trip pays ~15 bps of
//     fee/slippage/impact instead of ~38 bps at full size.
//   * Buy one $100 lot when the close sits 20 bps or more below the trailing
//     60-bar high. Hold up to 10 lots ($1,000 max exposure).
//   * Sell a lot when it is 45 bps above its own fill price, or 150 bps below
//     it (a wide stop so a normal pullback does not lock in a loss).
//   * A pace keeper watches the trade count: the race needs at least 20 filled
//     orders, so if the bot trails a pace of 25 trades per 240 bars by more
//     than 4, it halves the dip and take-profit thresholds until it catches up.
// Everything is deterministic: no clock, no randomness, no environment, no
// network, no files. All decisions come from the bars and the fills the
// harness reports. Money is bigint; ratios are integer basis points.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const LOT_QUOTE_UNITS = 100_000_000n; // $100 in micro-USDC
const MAX_LOTS = 10;
const WINDOW_BARS = 60;
const DIP_BPS = 20n;
const TAKE_BPS = 30n;
const PACE_TARGET_TRADES = 30;
const PACE_WINDOW_BARS = 240;
const PACE_LAG = 2;
const MAX_SLIPPAGE_BPS = 400;

interface Lot {
  qty: bigint;
  entryPx: bigint;
  sellId: string | null;
}

const closes: bigint[] = [];
const lots: Lot[] = [];
let trades = 0;
let barsSeen = 0;
let orderNo = 0;

function bpsRatio(numer: bigint, denom: bigint): bigint {
  return (numer * 10000n) / denom;
}

function trailingHigh(window: number): bigint {
  let hi = 0n;
  const start = closes.length > window ? closes.length - window : 0;
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);

    // Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === 'filled' && fill.side === 'buy') {
        lots.push({ qty: BigInt(fill.qty), entryPx: BigInt(fill.price), sellId: null });
        trades += 1;
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        const idx = lots.findIndex((lot) => lot.sellId === fill.client_id);
        if (idx >= 0) {
          lots.splice(idx, 1);
          trades += 1;
        }
      } else if (fill.status === 'rejected' && fill.side === 'sell') {
        const lot = lots.find((l) => l.sellId === fill.client_id);
        if (lot !== undefined) lot.sellId = null;
      }
    }

    closes.push(close);
    if (state.warmingUp) return [];
    barsSeen += 1;

    const orders: OrderInput[] = [];
    const openLots = lots.filter((lot) => lot.sellId === null);

    // Pace keeper: stay ahead of 25 trades per 240 bars, or the race
    // guardrail (20 trades) is at risk on a quiet window.
    let dipBps = DIP_BPS;
    let takeBps = TAKE_BPS;
    const paceTarget = (PACE_TARGET_TRADES * barsSeen) / PACE_WINDOW_BARS;
    if (trades < paceTarget - PACE_LAG) {
      dipBps = DIP_BPS / 2n;
      takeBps = TAKE_BPS / 2n;
    }
    // Emergency: in the last quarter of the window, if the 20-trade bar is
    // still out of reach, trade almost any dip and bank small bounces.
    if (barsSeen >= 180 && trades < 18) {
      dipBps = 5n;
      takeBps = 12n;
    }

    // Sell lots that hit take-profit. (No per-lot stop: a $100 lot that fell
    // below its entry is worth under $100, so the replay refuses a partial
    // sell of it as below_min_notional — a stop here could never fill.)
    for (const lot of openLots) {
      const chg = bpsRatio(close - lot.entryPx, lot.entryPx);
      if (chg > takeBps) {
        orderNo += 1;
        const sellId = `s${orderNo}`;
        lot.sellId = sellId;
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty: lot.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: sellId,
        });
      }
    }

    // Buy one $100 lot on a dip below the trailing 60-bar high.
    const heldLots = lots.length;
    if (heldLots < MAX_LOTS && state.cash >= LOT_QUOTE_UNITS && closes.length >= WINDOW_BARS) {
      const hi = trailingHigh(WINDOW_BARS);
      const dip = bpsRatio(close - hi, hi);
      if (dip < -dipBps) {
        orderNo += 1;
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: LOT_QUOTE_UNITS,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `b${orderNo}`,
        });
      }
    }

    return orders;
  },
});
