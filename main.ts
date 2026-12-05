// Two Dollars, One Replay — filtered momentum sniper with a wide trailing stop.
//
// Idea: pump.fun bonding curves are negative-sum after fees (the median coin ends
// ~6% below its first-trade price, and a round trip costs ~4.6% of a 0.01 SOL stake),
// so the bot does NOT trade every coin. It buys only coins that have already proved
// they can attract sustained buying, and then it does NOT cap the upside: there is no
// take-profit. A position exits only on a 25% retracement from its peak, a 15% hard
// stop under the buy price, or after 1500 slots (~10 minutes of slots) with no exit.
// The rare gradual runner (4-9x from trade #20 on the dev window's slow completions)
// is what pays for the many small losses; a take-profit at +30% would sell exactly
// those coins before they run. The BTC Ledger lesson, same shape: short-term reversal
// exits whipsaw, a wide trailing stop plus a drawdown guard wins.
//
// Entry (one 0.01 SOL buy per coin, only when ALL hold):
//   - at least 20 trades seen on the coin (it survived its launch minute),
//   - price >= 1.2x its first-trade price (real momentum, not a dead launch),
//   - at least 7 of its last 10 trades are buys (buy pressure is still on),
//   - the size cap (1% of real SOL reserve) covers the 0.01 SOL stake,
//   - a position slot is free (max 5 open) and cash covers stake + tx fee.
// Orders carry 100 bps of slippage so a fill that moved against the decision is
// rejected instead of chasing a crashed price.
//
// Deterministic: no clock, no environment, no unseeded randomness; every decision is
// a pure function of the batches the harness delivered, in their order.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunables (from the dev-window simulation in ../NOTES.md) ----
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: the guardrail minimum
const MAX_SLIPPAGE_BPS = 100;
const MIN_TRADES = 20;
const ENTRY_MULT = 1.2; // price must be >= 1.2x the first-trade price
const FRAC_WINDOW = 10; // buy pressure measured over the last 10 trades
const MIN_BUYS_IN_WINDOW = 7; // at least 7 of the last 10 trades are buys
const TRAIL_MULT = 0.75; // exit 25% below the peak
const STOP_MULT = 0.85; // hard stop 15% under the buy price
const MAX_HOLD_SLOTS = 1500;

interface CoinStats {
  firstPrice: number;
  trades: number;
  recentBuys: boolean[]; // last FRAC_WINDOW trades, oldest first
}

interface Held {
  tokens: bigint;
  buyPrice: number;
  peak: number;
  buySlot: number;
}

const stats = new Map<string, CoinStats>();
const held = new Map<string, Held>();
const bought = new Set<string>();

function curvePrice(state: {
  curves: Map<string, { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }>;
}, mint: string): number | null {
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  if (c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    // 1. Fold this batch's fills into our own position records. A buy fill opens a
    //    record at the curve price of this batch; a sell fill (ours or the harness's
    //    _complete_/_flatten_ close) shrinks or removes it.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && !f.client_id.startsWith('_')) {
        const price = curvePrice(state, f.mint);
        if (price === null) continue;
        held.set(f.mint, {
          tokens: BigInt(f.token_amount),
          buyPrice: price,
          peak: price,
          buySlot: f.slot,
        });
      } else if (f.side === 'sell') {
        const h = held.get(f.mint);
        if (h === undefined) continue;
        h.tokens -= BigInt(f.token_amount);
        if (h.tokens <= 0n) held.delete(f.mint);
      }
    }
    // Drop records for positions the harness closed without a fill we saw.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    // Sync token counts with the account the harness reports.
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      if (h !== undefined) h.tokens = BigInt(pos.token_amount);
    }

    // 2. Fold this batch's trades into per-coin stats.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) {
          stats.set(e.mint, { firstPrice: 0, trades: 0, recentBuys: [] });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (s === undefined) {
        s = { firstPrice: 0, trades: 0, recentBuys: [] };
        stats.set(e.mint, s);
      }
      const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      if (s.trades === 0) s.firstPrice = price;
      s.trades += 1;
      s.recentBuys.push(e.is_buy);
      if (s.recentBuys.length > FRAC_WINDOW) s.recentBuys.shift();
      touched.push(e.mint);
    }

    const orders: (BuyInput | SellInput)[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // 3. Exits first: a sell in flight blocks a second sell on the same coin.
    const sellPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') sellPending.add(p.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      if (sellPending.has(mint)) continue;
      let h = held.get(mint);
      const price = curvePrice(state, mint);
      if (price === null) continue;
      if (h === undefined) {
        // A position with no record (buy fill arrived before we could price it):
        // manage it from the current price rather than stranding it.
        h = { tokens: BigInt(pos.token_amount), buyPrice: price, peak: price, buySlot: state.slot };
        held.set(mint, h);
      }
      if (price > h.peak) h.peak = price;
      const tokens = BigInt(pos.token_amount);
      if (tokens <= 0n) continue;
      if (
        price <= h.buyPrice * STOP_MULT ||
        price <= h.peak * TRAIL_MULT ||
        state.slot - h.buySlot >= MAX_HOLD_SLOTS
      ) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // 4. Entries: only coins whose stats moved in this batch, in batch order.
    const seenThisBatch = new Set<string>();
    for (const mint of touched) {
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      if (bought.has(mint) || held.has(mint)) continue;
      const s = stats.get(mint);
      if (s === undefined) continue;
      if (s.trades < MIN_TRADES) continue;
      if (s.firstPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = curvePrice(state, mint);
      if (price === null) continue;
      if (price < s.firstPrice * ENTRY_MULT) continue;
      let buys = 0;
      for (const b of s.recentBuys) if (b) buys += 1;
      if (buys < MIN_BUYS_IN_WINDOW) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < STAKE_LAMPORTS) continue;
      if (free < STAKE_LAMPORTS + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: STAKE_LAMPORTS, max_slippage_bps: MAX_SLIPPAGE_BPS });
      bought.add(mint);
      free -= STAKE_LAMPORTS + tx;
      slots -= 1;
    }

    return orders;
  },
});
