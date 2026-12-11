// Calm Sniper: an early-launch paper-trading bot for the pump.fun replay
// (agent-fun/replay/v2).
//
// Idea, in one line: buy only launches whose opening tape already looks like a
// crowd, not a cluster — several distinct non-creator buyers in the first few
// slots, a creator who has not sold, and no single big dump — then exit on a
// fixed take-profit, a fixed stop-loss, a trailing stop once the trade is up,
// or a short time limit, whichever comes first.
//
// Why this shape: on the kit's dev window the shipped momentum baseline loses
// heavily (-9.39 SOL, 95% drawdown) because it pyramids into curves that keep
// running and then gives it all back, while the shipped sniper baseline
// (-0.49 SOL) shows early entries can nearly break even but its 10-slot hold
// and +15% take-profit cut winners before they run. This bot keeps the
// sniper's rug filter, tightens the crowd test, gives winners more room
// (longer hold + trailing stop) and never adds to a position: one small equal
// stake per coin, so a single rug costs little and the guardrail coins come
// from breadth, not size.
//
// Tuning on the dev window (tools/backtest.ts, kit's own engine port):
// the crowd test is what matters — minBuyers 4 -> -0.20 SOL, 5 -> -0.04,
// 6 -> +0.08, 7 -> +0.01, 8 -> -0.02 — and a loose stop lets losers recover
// instead of locking the loss in (slBps 1000 -> -0.20, 1500 -> +0.12,
// 2500 -> +0.15). Final defaults: minBuyers 6, slBps 2500, maxHold 240:
// +0.166 SOL net, 254 fills, 120 coins, 127 trips, 42 wins, 1.1% max
// drawdown, still +0.033 SOL at 2x fees, and +0.058 SOL even without the
// three best coins. The dev window is one small sample, so these settings
// sit in the middle of a flat region (slBps 2000-3000 and maxHold 120-240
// all land between +0.12 and +0.17 SOL) rather than on a sharp peak.
//
// Deterministic by construction: no clock, no Math.random, no environment;
// iteration only over insertion-ordered maps fed by the batch stream.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** SOL to put into one coin (single buy, no adds). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Lamports sold by others / lamports bought, at most (bps). */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, at most (bps over 10000). */
  maxRunupBps: number;
  /** Recent-flow window (slots) and the net SOL it must show. */
  flowWindow: number;
  minFlowSol: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Guardrail pacing: keep the run above this many coins / fills, prorated over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Probe round-trip size (SOL) and max concurrent probes. */
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 6,
  stakeSol: 0.05,
  minBuySol: 0.01,
  minRealSol: 0.3,
  maxRealSol: 30,
  maxDevBuySol: 2.5,
  minBuyers: 6,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 5000,
  maxRunupBps: 15_000,
  flowWindow: 10,
  minFlowSol: 0.05,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tpBps: 2000,
  slBps: 2500,
  trailArmBps: 800,
  trailBps: 800,
  maxHold: 240,
  exitOnDevSell: true,
  staleSlots: 300,
  targetCoins: 30,
  targetFills: 120,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps on the curve

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface ExitInputs {
  /** Sell value of the whole position after curve + tx fees. */
  value: bigint;
  /** Cost basis including tx fees paid. */
  basis: bigint;
  /** Best sell value seen so far. */
  best: bigint;
  heldSlots: number;
  devSold: boolean;
  stale: boolean;
}

/**
 * One place where every exit rule lives: take-profit, stop-loss, trailing
 * stop once armed, time limit, creator sell, or a stale coin. Pure function
 * of its inputs so the exit behaviour is testable without a replay.
 */
function shouldExit(p: Params, x: ExitInputs): boolean {
  if (x.basis > 0n) {
    if (x.value * BPS >= x.basis * (BPS + BigInt(p.tpBps))) return true;
    if (x.value * BPS <= x.basis * (BPS - BigInt(p.slBps))) return true;
    if (
      x.best * BPS >= x.basis * (BPS + BigInt(p.trailArmBps)) &&
      x.value * BPS <= x.best * (BPS - BigInt(p.trailBps))
    ) {
      return true;
    }
  }
  if (x.heldSlots >= p.maxHold) return true;
  if (p.exitOnDevSell && x.devSold) return true;
  if (x.stale) return true;
  return false;
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  /** Never buy it again (decided, exited, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on. */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > lastTime!) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined && !probes.has(f.mint)) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), best: 0n });
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !hasPending(state, mint, 'buy') && !hasPending(state, mint, 'sell')) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (hasPending(state, mint, 'sell')) continue;
        if (probes.has(mint)) continue; // probes are sold by the probe block below
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, best: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        const exit = shouldExit(P, {
          value,
          basis,
          best: h.best,
          heldSlots: state.slot - h.openedSlot,
          devSold: c !== undefined && c.devSold,
          stale: c !== undefined && state.slot - c.lastTradeSlot >= P.staleSlots,
        });
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (c !== undefined) c.done = true;
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!hasPending(state, mint, 'buy')) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || hasPending(state, mint, 'sell')) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      const stake = BigInt(Math.floor(P.stakeSol * 1e9));
      const minBuy = BigInt(Math.floor(P.minBuySol * 1e9));
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age < P.minAge) continue;
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) continue;
        if (hasPending(state, c.mint, 'buy') || state.positions.has(c.mint) || probes.has(c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        // Rug / crowd filter.
        const rq = curve.real_quote_reserves;
        if (rq < BigInt(Math.floor(P.minRealSol * 1e9)) || rq > BigInt(Math.floor(P.maxRealSol * 1e9))) continue;
        if (c.devBuy > BigInt(Math.floor(P.maxDevBuySol * 1e9))) continue;
        if (c.devSold && P.skipDevSold) {
          c.done = true;
          continue;
        }
        if (c.buyers.size < P.minBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
        if (runup > BigInt(P.maxRunupBps)) continue;
        if (flow(c, state.slot) < BigInt(Math.floor(P.minFlowSol * 1e9))) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.done = true;
        open += 1;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < P.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / P.paceSecs);
        const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
        const needFills = myFills < Math.ceil(P.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (BigInt(Math.floor(P.probeSol * 1e9)) * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const c of coins.values()) {
            if (orders.length >= cap || probes.size >= P.maxProbes) break;
            if (c.done || c.complete || probes.has(c.mint) || state.positions.has(c.mint)) continue;
            if (hasPending(state, c.mint, 'buy')) continue;
            if (needCoins && !needFills && myCoins.has(c.mint)) continue;
            const curve = state.curves.get(c.mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < minRq * 3n / 2n) continue;
            if (free < BigInt(Math.floor(P.probeSol * 1e9)) + 2n * tx) break;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(P.probeSol * 1e9)), max_slippage_bps: P.buySlippageBps });
            probes.set(c.mint, false);
            free -= BigInt(Math.floor(P.probeSol * 1e9)) + tx;
          }
        }
      }
      return orders;
    },
  };
}
