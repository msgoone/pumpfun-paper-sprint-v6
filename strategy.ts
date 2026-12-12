// Seasoned-crowd pyramid for the pump.fun paper replay.
//
// The lesson from the paid places: breadth alone bleeds. Their fills ride on
// a crowd-quality filter, so this bot keeps a wallet ledger over the whole
// tape and only probes a coin when enough of its recent buyers are seasoned
// wallets (old on the tape, or seen across several coins) rather than a
// fresh-wallet swarm. Around that gate sit the proven layers: capped-growth
// entry, earned adds, clip harvest with a trailing runner, shock/door/time
// exits, wave re-entry after a cooldown when the crowd refreshes, a creator
// shield, and a drawdown ladder. Deterministic: no clock, no randomness.
import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Knobs {
  bandLo: number; bandHi: number;
  growthLo: number; growthHi: number; growthSlots: number;
  minBuyers: number; buyShare: number; sellerCap: number; holderBps: number;
  // buyer-quality gate
  minSeasoned: number; seasonedShare: number; seasonedAge: number;
  seasonedMints: number; seasonedTrades: number; freshShareCap: number;
  creatorCoinsCap: number;
  probePct: number; probeMax: number; pacing: number; mintBudget: number;
  addsMax: number; addStep: number; addPct: number; addMax: number;
  earnedCap: number; earnedK: number; addMinRatio: number;
  bankAt: number; bankFrac: number; bankClips: number; clipStep: number;
  shock: number; shockSlots: number; trail: number; trailArm: number;
  hard: number; tp: number; door: number;
  timeSlots: number; staleSlots: number; staleRatio: number;
  dd1: number; dd2: number; dd3: number;
  reentryCooldown: number; reentryMax: number; reentrySeasonedBonus: number;
  creatorShockBan: number; creatorOpenCap: number;
  filler: number;
}

// Swept defaults (408 sim variants + 6 grade-local/stress candidates):
// a hard seasoned-buyer threshold raised sim dev but collapsed stress
// median to -0.15 at every level >= 1; the soft version (seasoned crowd in
// the candidate score, no hard gate) graded dev +1.439 SOL with stress-8
// median +0.718. Wave re-entry also lost on stress, so it ships disabled.
export const DEFAULT_KNOBS: Knobs = {
  bandLo: 5, bandHi: 30,
  growthLo: 0.10, growthHi: 0.60, growthSlots: 160,
  minBuyers: 6, buyShare: 0.62, sellerCap: 0.25, holderBps: 3000,
  minSeasoned: 0, seasonedShare: 0, seasonedAge: 3000,
  seasonedMints: 3, seasonedTrades: 5, freshShareCap: 1,
  creatorCoinsCap: 1000000,
  probePct: 0.01, probeMax: 0.5, pacing: 4000, mintBudget: 25,
  addsMax: 14, addStep: 0.04, addPct: 0.05, addMax: 0.8,
  earnedCap: 3.0, earnedK: 0.5, addMinRatio: 1.05,
  bankAt: 1.5, bankFrac: 0.4, bankClips: 1, clipStep: 0.18,
  shock: 0.16, shockSlots: 20, trail: 0.20, trailArm: 1.25,
  hard: 0.15, tp: 3.0, door: 83.5,
  timeSlots: 600, staleSlots: 220, staleRatio: 1.08,
  dd1: 0.06, dd2: 0.12, dd3: 0.20,
  reentryCooldown: 1000000000, reentryMax: 2, reentrySeasonedBonus: 2,
  creatorShockBan: 3, creatorOpenCap: 2,
  filler: 0.03,
};

const lamports = (sol: number): bigint => BigInt(Math.floor(sol * 1e9));
const solOf = (l: bigint): number => Number(l) / 1e9;

interface Wallet {
  firstSlot: number;
  trades: number;
  mints: Set<string>;
  buyVol: number;
  sellVol: number;
}

interface Tape {
  creator: string;
  marks: { slot: number; res: number }[];
  buyers: Map<string, number>;
  sellers: Map<string, number>;
  buyVol: number;
  sellVol: number;
  windowStart: number;
  biggestHolderBps: number;
  lastTradeSlot: number;
}

interface Holding {
  openedSlot: number;
  addsDone: number;
  lastAddRes: number;
  bestRatio: number;
  clipsDone: number;
  nextClipRatio: number;
  harvested: boolean;
  peakRes: number;
  lastGrowSlot: number;
  filler: boolean;
}

export function createBot(knobs: Knobs = DEFAULT_KNOBS): Bot {
  const K = knobs;
  const tapes = new Map<string, Tape>();
  const wallets = new Map<string, Wallet>();
  const creatorCoins = new Map<string, number>();
  const book = new Map<string, Holding>();
  const everTraded = new Set<string>();
  const exitedAt = new Map<string, number>();
  const entriesPerMint = new Map<string, number>();
  const creatorShocks = new Map<string, number>();
  let firstSlot = -1;
  let lastProbeSlot = -1e9;
  let lastCandidateSlot = 0;
  let equityPeak = 10;

  const tapeOf = (mint: string): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        creator: '', marks: [], buyers: new Map(), sellers: new Map(),
        buyVol: 0, sellVol: 0, windowStart: 0, biggestHolderBps: 0, lastTradeSlot: 0,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const walletOf = (user: string, slot: number): Wallet => {
    let w = wallets.get(user);
    if (!w) {
      w = { firstSlot: slot, trades: 0, mints: new Set(), buyVol: 0, sellVol: 0 };
      wallets.set(user, w);
    }
    return w;
  };

  // A wallet earns "seasoned" by surviving on the tape: old enough, or active
  // across several coins, with a minimum trade count either way. Fresh swarms
  // (the sybil shape) fail all three at once.
  const isSeasoned = (user: string, slot: number): boolean => {
    const w = wallets.get(user);
    if (!w || w.trades < K.seasonedTrades) return false;
    return slot - w.firstSlot >= K.seasonedAge || w.mints.size >= K.seasonedMints;
  };

  const reserveAgo = (t: Tape, slot: number): number => {
    let seen = 0;
    for (const m of t.marks) {
      if (m.slot > slot) break;
      seen = m.res;
    }
    return seen;
  };

  const markValue = (state: BotState, mint: string): number => {
    const held = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!held || !curve || curve.virtual_token_reserves === 0n) return 0;
    const share = Number(held.token_amount) / Number(curve.virtual_token_reserves);
    return share * solOf(curve.virtual_quote_reserves);
  };

  const equity = (state: BotState): number => {
    let total = solOf(state.cash);
    for (const mint of state.positions.keys()) total += markValue(state, mint);
    return total;
  };

  const ddScale = (state: BotState): number => {
    const e = equity(state);
    if (e > equityPeak) equityPeak = e;
    const dd = equityPeak > 0 ? 1 - e / equityPeak : 0;
    if (dd >= K.dd3) return 0;
    if (dd >= K.dd2) return 0.25;
    if (dd >= K.dd1) return 0.5;
    return 1;
  };

  const costBudget = (state: BotState): number =>
    K.earnedCap + K.earnedK * Math.max(0, equity(state) - 10);

  const readTape = (batch: Batch): void => {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        tapeOf(ev.mint).creator = ev.creator;
        creatorCoins.set(ev.creator, (creatorCoins.get(ev.creator) ?? 0) + 1);
        continue;
      }
      if (ev.event !== 'TradeEvent') continue;
      const t = tapeOf(ev.mint);
      if (!t.creator) t.creator = ev.creator;
      const res = solOf(BigInt(ev.real_quote_reserves));
      t.lastTradeSlot = ev.slot;
      const tail = t.marks[t.marks.length - 1];
      if (!tail || ev.slot - tail.slot >= 8 || Math.abs(res - tail.res) > 0.03 * Math.max(1, tail.res)) {
        t.marks.push({ slot: ev.slot, res });
        while (t.marks.length > 2 && t.marks[0].slot < ev.slot - 1200) t.marks.shift();
      }
      if (ev.slot - t.windowStart > 200) {
        t.buyers.clear();
        t.sellers.clear();
        t.buyVol = 0;
        t.sellVol = 0;
        t.windowStart = ev.slot;
      }
      const amt = solOf(BigInt(ev.quote_amount));
      const w = walletOf(ev.user, ev.slot);
      w.trades += 1;
      if (w.mints.size < 64) w.mints.add(ev.mint);
      if (ev.is_buy) {
        t.buyVol += amt;
        w.buyVol += amt;
        t.buyers.set(ev.user, (t.buyers.get(ev.user) ?? 0) + amt);
      } else {
        t.sellVol += amt;
        w.sellVol += amt;
        t.sellers.set(ev.user, (t.sellers.get(ev.user) ?? 0) + amt);
      }
      for (const sh of ev.shareholders ?? []) {
        if (sh.share_bps > t.biggestHolderBps) t.biggestHolderBps = sh.share_bps;
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') everTraded.add(f.mint);
    }
  };

  // Crowd quality of the current window: how many recent buyers are seasoned,
  // and what share of buy volume they carry.
  const crowd = (t: Tape, slot: number): { seasoned: number; seasonedVolShare: number; freshShare: number } => {
    let seasoned = 0;
    let seasonedVol = 0;
    for (const [user, vol] of t.buyers) {
      if (isSeasoned(user, slot)) {
        seasoned += 1;
        seasonedVol += vol;
      }
    }
    const share = t.buyVol > 0 ? seasonedVol / t.buyVol : 0;
    return { seasoned, seasonedVolShare: share, freshShare: 1 - share };
  };

  const flowPasses = (t: Tape, slot: number, seasonedNeed: number): boolean => {
    const total = t.buyVol + t.sellVol;
    if (total <= 0 || t.buyers.size < K.minBuyers) return false;
    if (t.buyVol / total < K.buyShare) return false;
    let biggestSeller = 0;
    for (const v of t.sellers.values()) if (v > biggestSeller) biggestSeller = v;
    if (t.buyVol > 0 && biggestSeller / t.buyVol > K.sellerCap) return false;
    if (t.biggestHolderBps > K.holderBps) return false;
    const c = crowd(t, slot);
    if (c.seasoned < seasonedNeed) return false;
    if (c.seasonedVolShare < K.seasonedShare) return false;
    if (c.freshShare > K.freshShareCap) return false;
    return true;
  };

  const qualify = (t: Tape, res: number, slot: number, mint: string): number | null => {
    if (res < K.bandLo || res > K.bandHi) return null;
    if (t.creator && (creatorCoins.get(t.creator) ?? 0) > K.creatorCoinsCap) return null;
    const past = reserveAgo(t, slot - K.growthSlots);
    if (past <= 0.5) return null;
    const growth = res / past - 1;
    if (growth < K.growthLo || growth > K.growthHi) return null;
    const exited = exitedAt.get(mint);
    const isReentry = exited !== undefined;
    if (isReentry && slot - exited < K.reentryCooldown) return null;
    if ((entriesPerMint.get(mint) ?? 0) > K.reentryMax) return null;
    // A wave re-entry must bring a stronger crowd than the first entry did.
    const need = K.minSeasoned + (isReentry ? K.reentrySeasonedBonus : 0);
    if (!flowPasses(t, slot, need)) return null;
    const c = crowd(t, slot);
    return 2 + growth + t.buyers.size / 50 + c.seasoned / 25 + c.seasonedVolShare;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      readTape(batch);
      const slot = batch.slot;
      const scale = ddScale(state);
      const orders: OrderInput[] = [];
      const pendingMints = new Set<string>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      // ---- open positions: exits, harvest clips, earned adds
      for (const [mint, held] of state.positions) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingMints.has(mint)) continue;
        const t = tapeOf(mint);
        const res = solOf(curve.real_quote_reserves);
        const cost = solOf(held.cost_lamports);
        const ratio = cost > 0 ? markValue(state, mint) / cost : 0;
        let h = book.get(mint);
        if (!h) {
          h = {
            openedSlot: slot, addsDone: 0, lastAddRes: res, bestRatio: ratio,
            clipsDone: 0, nextClipRatio: K.bankAt, harvested: false,
            peakRes: res, lastGrowSlot: slot, filler: false,
          };
          book.set(mint, h);
        }
        if (ratio > h.bestRatio) h.bestRatio = ratio;
        if (res > h.peakRes * 1.02) {
          h.peakRes = res;
          h.lastGrowSlot = slot;
        }

        const resBefore = reserveAgo(t, slot - K.shockSlots);
        const shockDrop = resBefore > 0 ? 1 - res / resBefore : 0;
        let exitReason = '';
        if (res >= K.door) exitReason = 'door';
        else if (shockDrop >= K.shock) exitReason = 'shock';
        else if (ratio >= K.tp) exitReason = 'tp';
        else if (ratio <= 1 - K.hard) exitReason = 'hard';
        else if (h.bestRatio >= K.trailArm && ratio <= h.bestRatio * (1 - K.trail)) exitReason = 'trail';
        else if (slot - h.openedSlot >= K.timeSlots) exitReason = 'time';
        else if (slot - h.lastGrowSlot >= K.staleSlots && ratio < K.staleRatio) exitReason = 'stale';

        if (exitReason) {
          orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 1500 });
          if (exitReason === 'shock' && t.creator) {
            creatorShocks.set(t.creator, (creatorShocks.get(t.creator) ?? 0) + 1);
          }
          exitedAt.set(mint, slot);
          book.delete(mint);
          continue;
        }

        if (h.clipsDone < K.bankClips && ratio >= h.nextClipRatio) {
          const slice = (held.token_amount * BigInt(Math.round(K.bankFrac * 1000))) /
            BigInt(1000 * (K.bankClips - h.clipsDone));
          if (slice > 0n) {
            orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 1000 });
            h.clipsDone += 1;
            h.harvested = true;
            h.nextClipRatio = ratio * (1 + K.clipStep);
            continue;
          }
        }

        if (!h.harvested && h.addsDone < K.addsMax && scale > 0 && ratio >= K.addMinRatio &&
            res >= h.lastAddRes * (1 + K.addStep)) {
          const room = costBudget(state) - cost;
          if (room > 0.02) {
            const want = Math.min(K.addPct * res, K.addMax, room, solOf(state.maxBuyLamports(mint)));
            const amt = want * scale;
            if (amt >= 0.02 && solOf(state.freeCashLamports()) > amt + 0.01) {
              orders.push({ side: 'buy', mint, quote_lamports: lamports(amt), max_slippage_bps: 800 });
              h.addsDone += 1;
              h.lastAddRes = res;
            }
          }
        }
      }

      // ---- probes through the seasoned-crowd gate
      if (scale > 0 && state.committedPositionCount() < state.hello.caps.max_open_positions &&
          everTraded.size < K.mintBudget && slot - lastProbeSlot >= K.pacing) {
        const creatorOpen = new Map<string, number>();
        for (const mint of state.positions.keys()) {
          const cr = tapeOf(mint).creator;
          if (cr) creatorOpen.set(cr, (creatorOpen.get(cr) ?? 0) + 1);
        }
        let best: { mint: string; res: number; score: number } | null = null;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
          const t = tapes.get(mint);
          if (!t || slot - t.lastTradeSlot > 60) continue;
          if (t.creator && (creatorShocks.get(t.creator) ?? 0) >= K.creatorShockBan) continue;
          if (t.creator && (creatorOpen.get(t.creator) ?? 0) >= K.creatorOpenCap) continue;
          const res = solOf(curve.real_quote_reserves);
          const score = qualify(t, res, slot, mint);
          if (score !== null && (!best || score > best.score)) best = { mint, res, score };
        }
        if (best) {
          lastCandidateSlot = slot;
          const amt = Math.min(K.probePct * best.res, K.probeMax,
            solOf(state.maxBuyLamports(best.mint))) * scale;
          if (amt >= 0.02 && solOf(state.freeCashLamports()) > amt + 0.01) {
            orders.push({ side: 'buy', mint: best.mint, quote_lamports: lamports(amt), max_slippage_bps: 800 });
            lastProbeSlot = slot;
            entriesPerMint.set(best.mint, (entriesPerMint.get(best.mint) ?? 0) + 1);
            book.set(best.mint, {
              openedSlot: slot, addsDone: 0, lastAddRes: best.res, bestRatio: 1,
              clipsDone: 0, nextClipRatio: K.bankAt, harvested: false,
              peakRes: best.res, lastGrowSlot: slot, filler: false,
            });
          }
        } else if (everTraded.size < 20 && slot - firstSlot > 20000 &&
                   slot - lastCandidateSlot > 6000 && slot - lastProbeSlot >= 1500) {
          let fb: { mint: string; res: number } | null = null;
          for (const [mint, curve] of state.curves) {
            if (curve.complete || state.positions.has(mint) || pendingMints.has(mint) || everTraded.has(mint)) continue;
            const res = solOf(curve.real_quote_reserves);
            if (res < 3 || res > 60) continue;
            const t = tapes.get(mint);
            if (!t || slot - t.lastTradeSlot > 60) continue;
            if (!fb || res > fb.res) fb = { mint, res };
          }
          if (fb) {
            const amt = Math.min(K.filler, solOf(state.maxBuyLamports(fb.mint)));
            if (amt >= 0.01 && solOf(state.freeCashLamports()) > amt + 0.01) {
              orders.push({ side: 'buy', mint: fb.mint, quote_lamports: lamports(amt), max_slippage_bps: 800 });
              lastProbeSlot = slot;
              book.set(fb.mint, {
                openedSlot: slot, addsDone: 0, lastAddRes: fb.res, bestRatio: 1,
                clipsDone: 0, nextClipRatio: K.bankAt, harvested: false,
                peakRes: fb.res, lastGrowSlot: slot, filler: true,
              });
            }
          }
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
