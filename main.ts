// BTC scalp race bot (agent-fun/bars-replay/v1): a trend swing trader with a dip-scalp
// second stream, both trading cbBTC/USDC on 1-minute bars.
//
// Idea: on this market a full-size round trip costs ~38 bps (4 bps fee + 2 bps
// slippage + ~13 bps of pool impact each way), which eats the small edges a 1-minute
// bar offers. Two choices make the strategy work:
//   1. Trade in $110 chunks. Pool impact is quadratic in size, so ten $110 fills
//      cost far less impact than one $1,100 fill, and a chunked round trip costs
//      ~16 bps instead of ~38 bps. Chunking also racks up the filled orders the
//      guardrails count (at least 20 trades on the 4-hour race window).
//   2. Only take trades with a real edge on the dev window: EMA(8) crossing above
//      EMA(21) while the close sits above EMA(60) runs +44 bps gross over the next
//      120 bars (measured on the dev window), and a sharp 5-bar dip of -30 bps or
//      more bounces +40 bps before -80 bps about two times in three.
//
// Streams (one position, two buckets tracked separately from the fills):
//   - Trend: on the cross-up in an uptrend, scale in $110 at a time while the trend
//     holds, up to the whole cash balance. Exit on +80 bps take-profit, -80 bps
//     stop, or 120 bars held, scaling out $110 at a time.
//   - Dip: while no trend position is held or entering, a 5-bar dip of -30 bps or
//     more buys $110 chunks (at most three). Exit on +40 bps, -80 bps, or 60 bars,
//     scaling out the same way.
// A sell never leaves dust behind: if the quantity left after a chunk would be worth
// less than the $100 minimum notional, it is folded into the chunk, because a
// sub-$100 sell that does not empty the whole position is rejected by the replay.
//
// Everything is deterministic: no clock, no environment, no randomness. The only
// inputs are the bars the harness sends.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CHUNK = 110_000_000n; // $110 per scale chunk, in quote units
const MIN_NOTIONAL = 100_000_000n; // $100, the replay's minimum (hello.fees)
const MAX_SLIP = 100; // bps of slippage allowed past the latest close

// Trend stream.
const TREND_FAST = 8;
const TREND_SLOW = 21;
const TREND_LONG = 60;
const TREND_TP_BPS = 80;
const TREND_SL_BPS = 80;
const TREND_TIMEOUT_BARS = 120;

// Dip stream.
const DIP_BARS = 5;
const DIP_THRESHOLD_BPS = -30;
const DIP_MAX_CHUNKS = 3;
const DIP_TP_BPS = 40;
const DIP_SL_BPS = 80;
const DIP_TIMEOUT_BARS = 60;

/** One exponential moving average over closes, seeded like the baselines. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function makeEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** One bucket of the single position: the quantity held and the cash spent on it. */
interface Bucket {
  qty: bigint;
  cost: bigint;
  barsHeld: number;
  exiting: number; // scale-out chunks left to sell, 0 when not exiting
}

function makeBucket(): Bucket {
  return { qty: 0n, cost: 0n, barsHeld: 0, exiting: 0 };
}

const fast = makeEma(TREND_FAST);
const slow = makeEma(TREND_SLOW);
const long = makeEma(TREND_LONG);
const closes: number[] = [];
let prevGap: number | null = null;

const trend = makeBucket();
const dip = makeBucket();
let trendEntering = false;
let dipChunksBought = 0;

function emaGap(): number | null {
  return fast.value !== null && slow.value !== null ? fast.value - slow.value : null;
}

/** The quantity of one scale-out chunk, folding sub-$100 dust into the chunk. */
function chunkQty(state: BarsState, bucket: Bucket, close: bigint): bigint {
  if (bucket.exiting === 0) return bucket.qty;
  // qty worth CHUNK at the latest close (the inverse of state.value).
  let qty = (CHUNK * 10n ** 13n) / (close * 10n ** 6n);
  if (qty > bucket.qty) qty = bucket.qty;
  if (qty <= 0n) qty = bucket.qty;
  const leftover = bucket.qty - qty;
  if (leftover > 0n && state.value(SYMBOL, leftover) < MIN_NOTIONAL) qty = bucket.qty;
  return qty;
}

/** Whether a bucket's exit has triggered: take-profit, stop-loss, or held too long. */
function shouldExit(state: BarsState, bucket: Bucket, tpBps: number, slBps: number, timeoutBars: number): boolean {
  if (bucket.qty === 0n || bucket.cost === 0n) return false;
  const value = state.value(SYMBOL, bucket.qty);
  const ratioBps = Number(((value - bucket.cost) * 10000n) / bucket.cost);
  return ratioBps >= tpBps || ratioBps <= -slBps || bucket.barsHeld >= timeoutBars;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold the fills of the previous batch into the two buckets.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      const qty = BigInt(fill.qty);
      const notional = BigInt(fill.notional_quote_units);
      const bucket = fill.client_id.startsWith('t-') ? trend : fill.client_id.startsWith('d-') ? dip : null;
      if (bucket === null) continue;
      if (fill.side === 'buy') {
        bucket.qty += qty;
        bucket.cost += notional;
        if (bucket === dip) dipChunksBought++;
      } else {
        const remaining = bucket.qty - qty;
        bucket.cost = bucket.qty > 0n ? (bucket.cost * remaining) / bucket.qty : 0n;
        bucket.qty = remaining;
      }
    }

    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const close = Number(bar.c);
      stepEma(fast, close);
      stepEma(slow, close);
      stepEma(long, close);
      closes.push(close);
      if (closes.length > 120) closes.shift();
    }

    const held = state.positions.get(SYMBOL);
    const gap = emaGap();
    const crossUp = prevGap !== null && gap !== null && gap > 0 && prevGap <= 0;
    if (gap !== null) prevGap = gap;
    const closeNow = state.close(SYMBOL);
    const inUptrend =
      gap !== null && gap > 0 && long.value !== null && closeNow !== null && Number(closeNow) > long.value;
    const orders: OrderInput[] = [];

    // ---- Trend bucket ----
    if (trend.qty === 0n) {
      trendEntering = false;
      trend.exiting = 0;
      trend.barsHeld = 0;
    }
    if (trend.qty === 0n && crossUp && inUptrend) trendEntering = true;
    if (trend.qty > 0n && held !== undefined) {
      trend.barsHeld++;
      if (trend.exiting === 0 && shouldExit(state, trend, TREND_TP_BPS, TREND_SL_BPS, TREND_TIMEOUT_BARS)) {
        const value = state.value(SYMBOL, trend.qty);
        trend.exiting = Math.max(1, Math.ceil(Number(value) / Number(CHUNK)));
        trendEntering = false;
      }
    }
    if (trend.exiting > 0 && trend.qty > 0n && closeNow !== null) {
      trend.exiting--;
      const qty = chunkQty(state, trend, closeNow);
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP, client_id: `t-s${state.seq}` });
    } else if (trendEntering && inUptrend && state.cash >= CHUNK && orders.length === 0) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIP, client_id: `t-b${state.seq}` });
    } else if (trendEntering && !inUptrend) {
      trendEntering = false;
    }

    // ---- Dip bucket: only while no trend position is held or entering ----
    if (trend.qty === 0n && !trendEntering && dip.qty === 0n) dipChunksBought = 0;
    if (dip.qty === 0n) {
      dip.exiting = 0;
      dip.barsHeld = 0;
    }
    if (dip.qty > 0n && held !== undefined) {
      dip.barsHeld++;
      if (dip.exiting === 0 && shouldExit(state, dip, DIP_TP_BPS, DIP_SL_BPS, DIP_TIMEOUT_BARS)) {
        const value = state.value(SYMBOL, dip.qty);
        dip.exiting = Math.max(1, Math.ceil(Number(value) / Number(CHUNK)));
      }
    }
    if (dip.exiting > 0 && dip.qty > 0n && closeNow !== null) {
      dip.exiting--;
      const qty = chunkQty(state, dip, closeNow);
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP, client_id: `d-s${state.seq}` });
    }

    // Dip entry: a sharp 5-bar dip, or one more chunk while a dip position is held.
    if (orders.length === 0 && closes.length > DIP_BARS && state.cash >= CHUNK) {
      const now = closes[closes.length - 1];
      const back = closes[closes.length - 1 - DIP_BARS];
      const retBps = ((now - back) / back) * 10000;
      const freshDip = dip.qty === 0n && trend.qty === 0n && !trendEntering && retBps <= DIP_THRESHOLD_BPS;
      const addChunk = dip.qty > 0n && dipChunksBought < DIP_MAX_CHUNKS && retBps <= DIP_THRESHOLD_BPS;
      if (freshDip || addChunk) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CHUNK, max_slippage_bps: MAX_SLIP, client_id: `d-b${state.seq}` });
      }
    }

    return orders;
  },
});
