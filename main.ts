// Conservative momentum bot for pump.fun paper replay (v2).
// Idea: most new curves die. Only risk a small stake after a curve has
// already shown repeated net buy inflow from several distinct buyers,
// and leave fast when the tape turns. Deterministic: no clock, no random.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 50n;        // 0.02 SOL per position
const MIN_BUY = LAMPORTS_PER_SOL / 200n;     // skip dust-sized fills
const STOP = 0.72;                           // hard stop: -28%
const TAKE = 1.9;                            // take profit: +90%
const TRAIL_ARM = 1.35;                      // trailing stop arms at +35%
const TRAIL_GIVEBACK = 0.82;                 // sell if back to 82% of peak
const MAX_HOLD_SLOTS = 900;                  // ~6 minutes at 400ms slots

interface Tape {
  buys: number;
  sells: number;
  buyers: Set<string>;
  net: bigint;          // net quote inflow, lamports
  firstSlot: number;
  lastSlot: number;
}
const tapes = new Map<string, Tape>();
const enteredAt = new Map<string, number>();
const peakRatio = new Map<string, number>();
const done = new Set<string>();              // never re-enter a mint

function priceOf(state: any, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;

    // 1) fold this batch's trades into per-mint tapes
    for (const e of batch.events as any[]) {
      if (e.event !== 'TradeEvent') continue;
      let t = tapes.get(e.mint);
      if (!t) {
        t = { buys: 0, sells: 0, buyers: new Set(), net: 0n, firstSlot: e.slot, lastSlot: e.slot };
        tapes.set(e.mint, t);
      }
      t.lastSlot = e.slot;
      const amt = BigInt(e.quote_amount ?? e.sol_amount ?? '0');
      if (e.is_buy) { t.buys++; t.net += amt; if (e.user) t.buyers.add(e.user); }
      else { t.sells++; t.net -= amt; }
    }

    // 2) exits first: stop, take-profit, trailing stop, or time
    for (const [mint, pos] of state.positions) {
      const p = priceOf(state, mint);
      if (p <= 0) continue;
      const ratio = (Number(pos.token_amount) * p) / Number(pos.cost_lamports);
      const peak = Math.max(peakRatio.get(mint) ?? 0, ratio);
      peakRatio.set(mint, peak);
      const held = batch.slot - (enteredAt.get(mint) ?? batch.slot);
      const trailingHit = peak >= TRAIL_ARM && ratio < peak * TRAIL_GIVEBACK;
      // sell-pressure exit: tape flipped to net outflow while we hold
      const t = tapes.get(mint);
      const tapeFlipped = !!t && t.sells > t.buys && t.net < 0n;
      if (ratio < STOP || ratio > TAKE || trailingHit || tapeFlipped || held > MAX_HOLD_SLOTS) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        done.add(mint);
      }
    }

    // 3) entries: strongest net inflow first, small fixed stake
    let slots = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const cands = [...tapes.entries()]
      .filter(([mint, t]) => !done.has(mint) && !state.positions.has(mint)
        && t.buys >= 8 && t.buyers.size >= 5
        && t.buys >= t.sells * 2                 // buyers clearly in control
        && t.net > LAMPORTS_PER_SOL / 2n
        && batch.slot - t.firstSlot >= 30         // survived the first seconds
        && batch.slot - t.lastSlot <= 120)        // still actively trading
      .sort((a, b) => (b[1].net > a[1].net ? 1 : -1));
    for (const [mint] of cands) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
      enteredAt.set(mint, batch.slot);
      free -= amount + tx;
      slots--;
    }
    return orders;
  },
});
