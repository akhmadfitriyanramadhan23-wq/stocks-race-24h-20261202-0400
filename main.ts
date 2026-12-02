// Dip Ladder — a mean-reversion bot for the stocks-race-24h-20261202-0400 bounty.
//
// Strategy in one paragraph: the four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX)
// wiggle minute by minute around a slow moving average, and the wiggles are big
// enough to pay for themselves — but only if you buy the dip and let the rebound
// run past the average instead of selling the moment price touches it. This bot
// watches a 30-bar exponential moving average (EMA) of each symbol's closes, buys
// when the close drops a volatility-sized step below that EMA, adds up to two
// more rungs if the dip deepens, and sells the whole position when the price has
// climbed back to 0.4% above the EMA with a profit, when it has made 0.9%, when
// it has lost 2%, when 240 bars have passed, or when the window is nearly over.
//
// Why these numbers (tuned on the published dev window, then checked for a
// plateau rather than a spike):
//   - A full round trip costs ~42 bps (10 bps fee + 5 bps modelled slippage +
//     ~6 bps of pool impact each way, plus the same again on the way out), so a
//     trade must catch a move clearly bigger than that. Buying a 0.15–0.45% dip
//     and selling 0.4% above the EMA clears roughly 0.55–0.85% of gross move.
//   - The dip size is set per symbol from how much that symbol actually moves:
//     NVDAX is the wild one (30-minute moves average ~0.41%), TSLAX next
//     (~0.17%), QQQX and SPYX barely move (~0.06–0.13%), so their dips are
//     smaller and rarer — but when they do dip that far, they revert hard.
//   - Selling at the EMA itself was tested and loses money: the rebound
//     overshoots the average, so the exit waits for EMA + 0.4%.
//   - The dev window punishes two mistakes hard, and both are guarded against:
//     buying in the last 90 bars (a dip bought at bar 1370 never has time to
//     revert, so no new entries after scored bar 1350), and holding a loser
//     for the whole window (a 240-bar time stop cuts the one position that
//     would otherwise sit underwater for six hours and block the next dip).
//   - Neighbouring parameter choices all stay profitable on the dev window
//     (PnL +$7 to +$13, 20–37 trades, max drawdown under 1%), so the bot is
//     not balanced on a single lucky threshold.
//
// Determinism: every decision is a pure function of the bars received and the
// hello seed (which is never used for randomness — there is none). No wall
// clock, no environment, no Math.random. EMA is float64 in a fixed order, all
// money maths is bigint. Two runs on the same window produce byte-identical
// action logs.
//
// Money is handled in micro-USDC (quote units, 10^-6 USDC) as bigints, exactly
// as the protocol sends it. Prices are raw integers at price_scale 7, read with
// Number() only for the EMA and the dip ratios, where float64 is exact enough.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ parameters

/** EMA length in bars (minutes). */
const EMA_BARS = 30;

/** Entry dip below the EMA, in basis points, per symbol (volatility-sized). */
const DIP_BPS: Record<string, number> = {
  NVDAX: 45, // 0.45%: the most volatile symbol, needs the deepest dip
  QQQX: 15, // 0.15%: quiet ETF, a dip this deep is rare and reverts hard
  SPYX: 15, // 0.15%: the quietest symbol, same treatment as QQQX
  TSLAX: 25, // 0.25%: mid-volatility single stock
};

/** Cash committed per ladder rung, in micro-USDC ($200). */
const STAKE_QUOTE_UNITS = 200_000_000n;
/** Ladder rungs at most (the first buy plus this many adds is 3 buys). */
const MAX_RUNGS = 3;
/** Each deeper rung needs the dip to widen by this fraction of the base dip. */
const RUNG_STEP = 0.3;
/** Bars to wait after an entry before adding the next rung. */
const RUNG_COOLDOWN_BARS = 2;

/** Take profit: sell when the position is worth this much over its cost. */
const TAKE_PROFIT_NUM = 1009n; // value * 1000 >= cost * 1009  (+0.9%)
const TAKE_PROFIT_DEN = 1000n;
/** Stop loss: sell when the position is worth this much under its cost. */
const STOP_LOSS_NUM = 98n; // value * 100 <= cost * 98  (-2%)
const STOP_LOSS_DEN = 100n;
/** Reversion exit: sell once price is this far above the EMA, with a profit. */
const EXIT_OVER_EMA_BPS = 40; // +0.4% above the EMA
/** Minimum profit (over cost) required for the reversion exit. */
const EXIT_MIN_PROFIT_NUM = 1002n; // value * 1000 >= cost * 1002  (+0.2%)
const EXIT_MIN_PROFIT_DEN = 1000n;
/** Time stop: sell a position held this many scored bars, win or lose. */
const MAX_HOLD_BARS = 240;
/** No new entries from this scored bar on (last 90 minutes of the window). */
const STOP_BUY_BAR = 1350;
/** Sell everything still open from this scored bar on (wind-down). */
const FORCE_SELL_BAR = 1400;

/** Slippage cap on every order, in bps (3%: far above the ~20 bps a fill
 *  actually moves, so fills are essentially never refused for slippage, while
 *  a wild gap still cannot fill us at a silly price). */
const MAX_SLIPPAGE_BPS = 300;

// ------------------------------------------------------------------ per-symbol state

interface PositionBook {
  /** Scored bar the position was opened on. */
  entryBar: number;
  /** Buys placed into this position so far (1 after the first buy). */
  rungs: number;
}

interface Series {
  /** EMA of closes, null until the first bar. */
  ema: number | null;
}

/** EMA state per symbol, updated only from that symbol's own fresh bars. */
const series = new Map<string, Series>();
/** Open-position bookkeeping, keyed by symbol. */
const book = new Map<string, PositionBook>();

/** Scored bars seen so far (batch seq minus any warm-up bars). */
function scoredBar(state: BarsState): number {
  return state.seq - state.warmupBars;
}

function emaOf(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) series.set(symbol, (s = { ema: null }));
  return s;
}

// ------------------------------------------------------------------ the bot

await runBars({
  onBatch(state, batch) {
    // Feed this batch's bars into the EMAs, in the order the harness sent
    // them, and remember which symbols actually printed a bar this minute.
    const fresh = new Set<string>();
    const alpha = 2 / (EMA_BARS + 1);
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      const s = emaOf(bar.symbol);
      const close = Number(bar.c);
      s.ema = s.ema === null ? close : alpha * close + (1 - alpha) * s.ema;
    }

    // Drop bookkeeping for positions the harness no longer holds (sold, or
    // flattened); create it for a position we hold but never recorded.
    for (const symbol of [...book.keys()]) {
      if (!state.positions.has(symbol)) book.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      if (!book.has(symbol)) book.set(symbol, { entryBar: scoredBar(state), rungs: 1 });
    }

    // During warm-up (if the hello carries any) we only build history.
    if (state.warmingUp) return [];

    const barNo = scoredBar(state);
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      // No fresh bar, no fresh information: leave this symbol alone.
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol);
      const ema = s?.ema;
      const close = state.close(symbol);
      if (ema === null || ema === undefined || close === null) continue;

      const dipBps = DIP_BPS[symbol] ?? 15;
      // Dip below the EMA, in basis points: positive when price is under it.
      const dip = ((ema - Number(close)) / ema) * 10_000;
      const held = state.positions.get(symbol);

      if (held !== undefined) {
        const record = book.get(symbol)!;
        const value = state.value(symbol, held.qty);
        const cost = held.cost;
        const overEma = ((Number(close) - ema) / ema) * 10_000;
        const heldBars = barNo - record.entryBar;

        const takeProfit = value * TAKE_PROFIT_DEN >= cost * TAKE_PROFIT_NUM;
        const stopLoss = value * STOP_LOSS_DEN <= cost * STOP_LOSS_NUM;
        const timeStop = heldBars >= MAX_HOLD_BARS;
        const windDown = barNo >= FORCE_SELL_BAR;
        const reverted =
          overEma >= EXIT_OVER_EMA_BPS &&
          value * EXIT_MIN_PROFIT_DEN >= cost * EXIT_MIN_PROFIT_NUM;

        if (takeProfit || stopLoss || timeStop || windDown || reverted) {
          // Sell the whole position. It empties the position, so the
          // minimum-notional rule cannot refuse it.
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }

        // Ladder: the dip deepened since we bought, so add another rung at
        // the same stake — averaging down into a dip that is still widening,
        // never into one that already turned.
        if (
          record.rungs < MAX_RUNGS &&
          heldBars >= RUNG_COOLDOWN_BARS &&
          dip >= dipBps * (1 + RUNG_STEP * record.rungs)
        ) {
          const room = state.weightRoom(symbol);
          let stake = STAKE_QUOTE_UNITS;
          if (stake > room) stake = room;
          if (stake > cashLeft) stake = cashLeft;
          if (stake >= BigInt(state.hello.fees.min_notional_quote_units) && stake > 0n) {
            buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= stake;
            record.rungs += 1;
          }
        }
        continue;
      }

      // Flat: open a first rung on a volatility-sized dip, unless the window
      // is nearly over (a late dip has no time left to revert).
      if (barNo < STOP_BUY_BAR && dip >= dipBps) {
        const room = state.weightRoom(symbol);
        let stake = STAKE_QUOTE_UNITS;
        if (stake > room) stake = room;
        if (stake > cashLeft) stake = cashLeft;
        if (stake >= BigInt(state.hello.fees.min_notional_quote_units) && stake > 0n) {
          buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= stake;
          book.set(symbol, { entryBar: barNo, rungs: 1 });
        }
      }
    }

    // Sells first (their proceeds land at the next open and never fund a buy
    // of this reply), then buys. At most 4 + 4 orders: far under the cap.
    return [...sells, ...buys];
  },
});
