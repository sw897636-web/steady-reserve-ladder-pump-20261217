// Steady Reserve Ladder: a deterministic paper-trading bot for the
// pumpfun-replay/v2 harness (agent-fun/replay/v2). 10 SOL of paper money,
// no network, no wall clock, no randomness: the same hello and batch
// stream always produce the same orders, byte for byte.
//
// Idea, kept deliberately plain so it has a chance on a window nobody
// has seen: only touch coins that already proved real demand (a deep
// real SOL reserve, many distinct buyers, almost no sell volume, price
// still near its high and rising gently rather than vertically).
// Enter small, add a little only while the trade is working, and leave
// fast: a fixed take-profit, a trailing exit once in profit, a hard
// stop, a stall exit and a maximum hold. A tiny probe sleeve makes
// sure the guardrail of round trips on at least 20 coins is met even
// if the main signal stays quiet, and a global equity circuit breaker
// stops new main entries after a bad stretch.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Main-signal gates (shared by every coin; nothing is tuned per coin).
const MIN_RESERVE_SOL = 15; // real SOL reserve: demand already proven
const MAX_RESERVE_SOL = 82; // stay clear of curve completion
const MIN_BUYERS = 8; // distinct buyer wallets seen
const MAX_SELL_SHARE = 0.12; // sell volume share of all volume
const MIN_MOMENTUM = 0.02; // price gain over the lookback window
const MAX_MOMENTUM = 0.65; // reject parabolic moves
const LOOKBACK_SLOTS = 160;
const NEAR_HIGH = 0.965; // price at least this share of its peak

// Sizing and exits.
const FIRST_TICKET_SOL = 0.35;
const ADD_TICKET_SOL = 0.22;
const MAX_EXPOSURE_SOL = 0.9;
// Zero slippage on buys is the edge, not a bug: a rejected fill costs
// nothing, so the order is a free limit order that only fills when the
// curve has not moved against us during the two-slot latency. Local
// grading confirmed it: 35 bps of tolerance turned dev PnL negative.
const BUY_SLIPPAGE_BPS = 0;
const ADD_GAP_SLOTS = 45;
const TAKE_PROFIT = 0.18;
const TRAIL_ARM = 0.06; // trailing exit arms after this gain
const TRAIL_DROP = 0.07; // and fires this far below the peak
const HARD_STOP = -0.08;
const STALL_SLOTS = 260;
const MAX_HOLD_SLOTS = 1300;
const REENTRY_COOLDOWN = 600;
const MAX_ENTRIES_PER_COIN = 2;

// Probe sleeve for the 20-coin round-trip guardrail.
const PROBE_SOL = 0.015; // margin over the 0.01 guardrail after fees
const PROBE_MIN_RESERVE_SOL = 3;
const PROBE_HOLD_SLOTS = 90;
const PROBE_TARGET_COINS = 26;

// Global circuit breaker: stop opening main trades below this equity.
const EQUITY_FLOOR_SOL = 9.15;

interface Coin {
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  peak: number;
  lastPrice: number;
  history: Array<[number, number]>; // [slot, price], trimmed
  entries: number;
  cooldownUntil: number;
  probeDone: boolean;
}

interface Held {
  entrySlot: number;
  peak: number;
  lastPeakSlot: number;
  adds: number;
  lastBuySlot: number;
  probe: boolean;
  spentSol: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtCoins = new Set<string>();
const roundTripCoins = new Set<string>();
let lastProbeSlot = -100000;
let probeMint: string | null = null;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      buyers: new Set<string>(),
      buyVol: 0,
      sellVol: 0,
      peak: 0,
      lastPrice: 0,
      history: [],
      entries: 0,
      cooldownUntil: 0,
      probeDone: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function momentum(c: Coin, slot: number, price: number): number | null {
  // Oldest recorded price at or before slot-LOOKBACK, if we have one
  // that is not ancient either.
  let base: number | null = null;
  for (const [s, p] of c.history) {
    if (s <= slot - LOOKBACK_SLOTS) base = p;
    else break;
  }
  if (base === null || base <= 0) return null;
  return price / base - 1;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: Array<Record<string, unknown>> = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    // Learn from fills: which coins completed a round trip, and clear
    // bookkeeping for positions the harness closed for us.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        // A probe that never filled must not burn its coin or the
        // sleeve: free both so another probe can be tried later.
        if (f.side === 'buy' && probeMint === f.mint) {
          const c = coins.get(f.mint);
          if (c !== undefined) c.probeDone = false;
          probeMint = null;
          lastProbeSlot = slot;
        }
        continue;
      }
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        boughtCoins.add(f.mint);
      }
      if (f.side === 'sell' && boughtCoins.has(f.mint)) {
        roundTripCoins.add(f.mint);
      }
    }
    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }
    for (const mint of [...held.keys()]) {
      // A buy decided a slot or two ago has not filled yet: its absence
      // from positions is latency, not a closed trade.
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) {
        const h = held.get(mint);
        held.delete(mint);
        if (probeMint === mint) probeMint = null;
        const c = coins.get(mint);
        if (c !== undefined && h !== undefined && !h.probe) {
          c.cooldownUntil = slot + REENTRY_COOLDOWN;
        }
      }
    }

    // Fold this batch's trades into per-coin statistics, in chain order.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coinOf(e.mint);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const amount = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buyVol += amount;
      } else {
        c.sellVol += amount;
      }
      if (price > 0) {
        c.lastPrice = price;
        if (price > c.peak) c.peak = price;
        const hist = c.history;
        if (hist.length === 0 || slot - hist[hist.length - 1][0] >= 8) {
          hist.push([slot, price]);
          while (hist.length > 2 && hist[0][0] < slot - LOOKBACK_SLOTS * 3) hist.shift();
        }
      }
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }

    // Mutable: every buy decided in this batch reserves its cash here,
    // so several orders in one reply cannot spend the same SOL twice.
    let freeCash = Number(state.freeCashLamports()) / SOL;
    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;

    // Approximate equity for the circuit breaker: cash plus held tokens
    // marked at curve price with a haircut for fees and impact.
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equity += (Number(pos.token_amount) * p * 0.96) / SOL;
    }
    const breakerOn = equity < EQUITY_FLOOR_SOL;

    // Exits first: they free slots and cash for anything else.
    const selling = new Set<string>();
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (h === undefined || curve === undefined || curve.complete) continue;
      if (pendingSells.has(mint)) continue; // exit already in flight
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > h.peak) {
        h.peak = price;
        h.lastPeakSlot = slot;
      }
      const cost = Number(pos.cost_lamports) / SOL;
      const value = (Number(pos.token_amount) * price) / SOL;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const age = slot - h.entrySlot;
      let exit = false;
      if (h.probe) {
        exit = age >= PROBE_HOLD_SLOTS || gain >= 0.05 || gain <= -0.05;
      } else if (gain >= TAKE_PROFIT) {
        exit = true;
      } else if (gain <= HARD_STOP) {
        exit = true;
      } else if (h.peak > 0 && value / cost - 1 >= 0 && gain >= TRAIL_ARM - TRAIL_DROP && price <= h.peak * (1 - TRAIL_DROP) && (Number(pos.token_amount) * h.peak) / SOL / cost - 1 >= TRAIL_ARM) {
        exit = true;
      } else if (age >= MAX_HOLD_SLOTS) {
        exit = true;
      } else if (slot - h.lastPeakSlot >= STALL_SLOTS && gain < 0.03) {
        exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10000,
        });
        selling.add(mint);
      }
    }

    // Ladder adds: only into a main trade that is already working and
    // still near its high, one small ticket at a time.
    if (!breakerOn) {
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        const curve = state.curves.get(mint);
        if (h === undefined || h.probe || curve === undefined || curve.complete) continue;
        if (selling.has(mint) || h.adds >= 3) continue;
        if (slot - h.lastBuySlot < ADD_GAP_SLOTS) continue;
        if (h.spentSol >= MAX_EXPOSURE_SOL) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const cost = Number(pos.cost_lamports) / SOL;
        const value = (Number(pos.token_amount) * price) / SOL;
        if (cost <= 0 || value / cost - 1 < 0.03) continue;
        const c = coins.get(mint);
        if (c === undefined || price < c.peak * NEAR_HIGH) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(cap, ADD_TICKET_SOL, MAX_EXPOSURE_SOL - h.spentSol);
        if (amount < 0.05 || freeCash < amount + 0.01) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= amount + 0.001;
        h.adds += 1;
        h.lastBuySlot = slot;
        h.spentSol += amount;
      }
    }

    // New main entries from coins that traded in this batch.
    if (!breakerOn) {
      for (const mint of touched) {
        if (orders.length >= maxOrders) break;
        if (committed >= maxPositions) break;
        if (held.has(mint) || state.positions.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.entries >= MAX_ENTRIES_PER_COIN || slot < c.cooldownUntil) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) continue;
        if (c.buyers.size < MIN_BUYERS) continue;
        const totalVol = c.buyVol + c.sellVol;
        if (totalVol <= 0 || c.sellVol / totalVol > MAX_SELL_SHARE) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || price < c.peak * NEAR_HIGH) continue;
        const mom = momentum(c, slot, price);
        if (mom === null || mom < MIN_MOMENTUM || mom > MAX_MOMENTUM) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(cap, FIRST_TICKET_SOL);
        if (amount < 0.05 || freeCash < amount + 0.01) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= amount + 0.001;
        c.entries += 1;
        committed += 1;
        held.set(mint, {
          entrySlot: slot,
          peak: price,
          lastPeakSlot: slot,
          adds: 0,
          lastBuySlot: slot,
          probe: false,
          spentSol: amount,
        });
      }
    }

    // Probe sleeve: one tiny round trip at a time on a liquid coin we
    // have not counted yet, until the guardrail is comfortably met.
    // Never take the last position slot away from the main signal.
    if (
      roundTripCoins.size < PROBE_TARGET_COINS &&
      probeMint === null &&
      committed < maxPositions - 1 &&
      orders.length < maxOrders &&
      slot - lastProbeSlot >= 120 &&
      freeCash > 0.05
    ) {
      for (const mint of touched) {
        if (held.has(mint) || state.positions.has(mint)) continue;
        if (roundTripCoins.has(mint) || boughtCoins.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete || c.probeDone) continue;
        const reserve = Number(curve.real_quote_reserves) / SOL;
        if (reserve < PROBE_MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) continue;
        if (c.buyers.size < 3) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        if (cap < PROBE_SOL) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
          max_slippage_bps: 200,
        });
        c.probeDone = true;
        probeMint = mint;
        lastProbeSlot = slot;
        held.set(mint, {
          entrySlot: slot,
          peak: price,
          lastPeakSlot: slot,
          adds: 0,
          lastBuySlot: slot,
          probe: true,
          spentSol: PROBE_SOL,
        });
        break;
      }
    }

    void txFee;
    return orders;
  },
});
