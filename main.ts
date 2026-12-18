
// Conservative momentum bot for pump.fun paper replay.
// Buy small only after a curve shows repeated net buy inflow from several
// distinct buyers; sell whole position on stop-loss, take-profit, or time.
// Deterministic: no clock, no randomness.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 50n;          // 0.02 SOL per position
const MIN_BUY = LAMPORTS_PER_SOL / 200n;       // 0.005 SOL
const STOP = 0.72;                              // sell if value < 72% of cost
const TAKE = 1.9;                               // sell if value > 190% of cost
const MAX_HOLD_SLOTS = 900;

interface Tape { buys: number; sells: number; buyers: Set<string>; net: bigint; firstSlot: number; lastPrice: number; }
const tapes = new Map<string, Tape>();
const enteredAt = new Map<string, number>();
const done = new Set<string>();

function priceOf(state: any, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    for (const e of batch.events as any[]) {
      if (e.event !== 'TradeEvent') continue;
      let t = tapes.get(e.mint);
      if (!t) { t = { buys: 0, sells: 0, buyers: new Set(), net: 0n, firstSlot: e.slot, lastPrice: 0 }; tapes.set(e.mint, t); }
      const amt = BigInt(e.quote_amount ?? e.sol_amount ?? '0');
      if (e.is_buy) { t.buys++; t.net += amt; if (e.user) t.buyers.add(e.user); }
      else { t.sells++; t.net -= amt; }
    }
    // exits first
    for (const [mint, pos] of state.positions) {
      const p = priceOf(state, mint);
      if (p <= 0) continue;
      const value = Number(pos.token_amount) * p;
      const cost = Number(pos.cost_lamports);
      const held = batch.slot - (enteredAt.get(mint) ?? batch.slot);
      if (value < cost * STOP || value > cost * TAKE || held > MAX_HOLD_SLOTS) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        done.add(mint);
      }
    }
    // entries
    let slots = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const cands = [...tapes.entries()]
      .filter(([mint, t]) => !done.has(mint) && !state.positions.has(mint)
        && t.buys >= 8 && t.buyers.size >= 5 && t.net > LAMPORTS_PER_SOL / 2n
        && batch.slot - t.firstSlot >= 30)
      .sort((a, b) => (b[1].net > a[1].net ? 1 : -1));
    for (const [mint] of cands) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
      enteredAt.set(mint, batch.slot);
      free -= amount + tx; slots--;
    }
    return orders;
  },
});
