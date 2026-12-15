// pump-sprint-dec15-bot: deterministic paper-trading bot for make.fun's
// pumpfun-replay harness (6h window, 10 SOL paper capital, at most 5 open
// positions, one batch's buys on a mint capped at 100 bps of its real SOL
// reserve, no shorts). Paper money only; no real funds are traded.
//
// Strategy: the 1%-of-reserve order cap means a meaningful 0.12-0.30 SOL
// ticket needs a curve already holding roughly 14-72 SOL of real reserve,
// which also screens out the freshest rugs. The bot only buys curves in
// that band whose last ~200 slots show broad net buy flow (several distinct
// buyers, nobody dominating) and a price trending up without going
// vertical. Exits are mechanical: take-profit, a trailing stop once well
// in profit, hard stop-loss, momentum decay and a time stop. A pacing
// controller watches the guardrail (>= 20 distinct coins round-tripped,
// drawdown <= 50%): when distinct-coin progress lags the clock it relaxes
// the entry filters in tiers and takes small qualifying trips late; a
// drawdown brake far below the guardrail shrinks size, then stops normal
// entries. Everything flattens before the window ends.
//
// Determinism: no clock, no environment, no Math.random. Batch slots are
// the only time; candidates sort by (score desc, mint asc), so two runs on
// the same data reply byte-identically.
//
// Run by the grader as `node main.ts`; vendor/makefun-bot.ts is the kit SDK.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const SOL = 1_000_000_000;
const WINDOW_SLOTS = 54_000; // 6h at ~0.4s/slot; pacing only, never fills
const FLOW_WINDOW = 200; // slots of flow examined per entry (~80s)
const FEE_RATE = 0.0125; // protocol + creator, per side, for estimates

const BASE_SIZE_SOL = 0.22;
const MIN_SIZE_SOL = 0.12;
const MAX_SIZE_SOL = 0.3;
const MIN_RESERVE_SOL = 14;
const MAX_RESERVE_SOL = 72;

const TAKE_PROFIT = 0.35;
const TRAIL_ARM = 0.15; // trailing stop arms once up this much
const TRAIL_DROP = 0.12; // sell after falling this far from the peak
const STOP_LOSS = -0.18;
const TIME_STOP_SLOTS = 9_000; // ~1h

const GUARDRAIL_DISTINCT = 20;
const FLATTEN_FRACTION = 0.96;

// ---------------------------------------------------------------- state

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Held {
  entrySlot: number;
  peakRatio: number; // best value/cost seen
}

const flow = new Map<string, FlowTrade[]>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
const lastSellSlot = new Map<string, number>();
const REBUY_COOLDOWN_SLOTS = 1_500; // ~10 min before re-entering a sold mint
let startSlot: number | null = null;
let peakEquity = 0;

// ---------------------------------------------------------------- helpers

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function positionValueSol(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const price = priceOf(state, mint);
  if (!pos || price === null) return null;
  return (Number(pos.token_amount) * price * (1 - FEE_RATE)) / SOL;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) {
    total += positionValueSol(state, mint) ?? 0;
  }
  return total;
}

function pendingMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) out.add(p.order.mint);
  return out;
}

interface FlowStats {
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  distinctBuyers: number;
  topBuyerShare: number;
}

function flowStats(mint: string, nowSlot: number): FlowStats {
  const trades = flow.get(mint) ?? [];
  const byBuyer = new Map<string, number>();
  let buys = 0;
  let sells = 0;
  let buySol = 0;
  let sellSol = 0;
  for (const t of trades) {
    if (nowSlot - t.slot > FLOW_WINDOW) continue;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sells += 1;
      sellSol += t.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) top = Math.max(top, v);
  return {
    buys,
    sells,
    buySol,
    sellSol,
    distinctBuyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
  };
}

// Price ratio versus ~FLOW_WINDOW slots ago, from the trade stream's
// reserve snapshots kept alongside flow (stored as pseudo-trades is overkill;
// instead track first/last price samples per mint).
const priceSamples = new Map<string, { slot: number; price: number }[]>();

function trendRatio(mint: string, nowSlot: number, price: number): number {
  const samples = priceSamples.get(mint) ?? [];
  let base: number | null = null;
  for (const s of samples) {
    if (nowSlot - s.slot <= FLOW_WINDOW) {
      base = s.price;
      break;
    }
  }
  if (base === null || base <= 0) return 1;
  return price / base;
}

// ---------------------------------------------------------------- strategy

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (startSlot === null) startSlot = slot;
  const elapsed = Math.min(1, Math.max(0, (slot - startSlot) / WINDOW_SLOTS));

  // Fold this batch's events into flow and price samples.
  for (const ev of batch.events) {
    if (ev.event !== 'TradeEvent') continue;
    const list = flow.get(ev.mint) ?? [];
    list.push({
      slot: ev.slot,
      buy: ev.is_buy,
      sol: Number(ev.sol_amount) / SOL,
      user: ev.user,
    });
    flow.set(ev.mint, list);
    const vt = Number(ev.virtual_token_reserves);
    if (vt > 0) {
      const samples = priceSamples.get(ev.mint) ?? [];
      samples.push({
        slot: ev.slot,
        price: Number(ev.virtual_quote_reserves) / vt,
      });
      priceSamples.set(ev.mint, samples);
    }
  }
  // Prune old flow/samples so memory stays bounded over 6h.
  if (batch.seq % 200 === 0) {
    for (const [mint, list] of flow) {
      const kept = list.filter((t) => slot - t.slot <= FLOW_WINDOW * 2);
      if (kept.length === 0 && !state.positions.has(mint)) flow.delete(mint);
      else flow.set(mint, kept);
    }
    for (const [mint, list] of priceSamples) {
      const kept = list.filter((s) => slot - s.slot <= FLOW_WINDOW * 2);
      if (kept.length === 0 && !state.positions.has(mint)) {
        priceSamples.delete(mint);
      } else {
        priceSamples.set(mint, kept);
      }
    }
  }

  // Learn round trips from fills; remember first-seen holdings.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') boughtMints.add(fill.mint);
    if (fill.side === 'sell' && boughtMints.has(fill.mint)) {
      roundTripped.add(fill.mint);
      lastSellSlot.set(fill.mint, fill.slot);
    }
  }
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) held.set(mint, { entrySlot: slot, peakRatio: 1 });
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }

  const equity = equitySol(state);
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const orders: OrderInput[] = [];
  const pending = pendingMints(state);
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const flattening = elapsed >= FLATTEN_FRACTION;

  // ---- exits first
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pending.has(mint)) continue;
    const value = positionValueSol(state, mint);
    const cost = Number(pos.cost_lamports) / SOL;
    if (value === null || cost <= 0) continue;
    const ratio = value / cost;
    const h = held.get(mint) ?? { entrySlot: slot, peakRatio: ratio };
    h.peakRatio = Math.max(h.peakRatio, ratio);
    held.set(mint, h);
    const stats = flowStats(mint, slot);
    const momentumDead =
      stats.sellSol > stats.buySol * 1.5 && stats.sells >= 3 && ratio < 1.05;
    const shouldSell =
      flattening ||
      ratio >= 1 + TAKE_PROFIT ||
      ratio <= 1 + STOP_LOSS ||
      (h.peakRatio >= 1 + TRAIL_ARM &&
        ratio <= h.peakRatio * (1 - TRAIL_DROP)) ||
      slot - h.entrySlot >= TIME_STOP_SLOTS ||
      momentumDead;
    if (shouldSell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 800,
      });
      pending.add(mint);
    }
  }

  // ---- entries
  if (flattening) return orders;
  const slotsFree =
    state.hello.caps.max_open_positions - state.committedPositionCount();
  if (slotsFree <= 0) return orders;

  // Pacing: distinct-coin progress versus the clock decides filter tiers.
  const expectedDistinct = GUARDRAIL_DISTINCT * elapsed;
  const lag = expectedDistinct - roundTripped.size;
  const tier = lag > 6 ? 2 : lag > 2.5 ? 1 : 0;
  const minBuyers = tier === 2 ? 2 : tier === 1 ? 3 : 4;
  const maxTopShare = tier === 2 ? 0.75 : tier === 1 ? 0.6 : 0.5;
  const minTrend = tier === 2 ? 0.98 : tier === 1 ? 1.0 : 1.02;
  const maxTrend = 1.45;
  const reserveBand: [number, number] =
    tier === 2 ? [8, 110] : tier === 1 ? [11, 90] : [MIN_RESERVE_SOL, MAX_RESERVE_SOL];

  // Drawdown brake: shrink, then stop normal entries well under 50%.
  if (drawdown > 0.35 && tier === 0) return orders;
  const sizeScale = drawdown > 0.25 ? 0.5 : drawdown > 0.15 ? 0.75 : 1;

  interface Candidate {
    mint: string;
    score: number;
    sizeSol: number;
  }
  const candidates: Candidate[] = [];
  for (const curve of state.curves.values()) {
    const mint = curve.mint;
    if (curve.complete || pending.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const soldAt = lastSellSlot.get(mint);
    if (soldAt !== undefined && slot - soldAt < REBUY_COOLDOWN_SLOTS) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < reserveBand[0] || reserveSol > reserveBand[1]) continue;
    if (slot - curve.reserves_slot > 60) continue; // stale curve
    const price = priceOf(state, mint);
    if (price === null) continue;
    const stats = flowStats(mint, slot);
    if (stats.distinctBuyers < minBuyers) continue;
    if (stats.topBuyerShare > maxTopShare) continue;
    if (stats.buySol <= stats.sellSol) continue;
    if (stats.buys < stats.sells) continue;
    const trend = trendRatio(mint, slot, price);
    if (trend < minTrend || trend > maxTrend) continue;
    const netFlow = stats.buySol - stats.sellSol;
    const score =
      netFlow * Math.min(2, stats.distinctBuyers / 4) * (1 - stats.topBuyerShare);
    const sizeSol = Math.min(
      MAX_SIZE_SOL,
      Math.max(MIN_SIZE_SOL, BASE_SIZE_SOL * sizeScale),
    );
    candidates.push({ mint, score, sizeSol });
  }
  candidates.sort(
    (a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
  );

  let freeCash = Number(state.freeCashLamports()) / SOL;
  let opened = 0;
  for (const cand of candidates) {
    if (opened >= slotsFree || orders.length >= maxOrders) break;
    const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
    const spend = Math.min(cand.sizeSol, capSol * 0.98, freeCash - 0.02);
    if (spend < 0.05) continue;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: BigInt(Math.floor(spend * SOL)),
      max_slippage_bps: 600,
    });
    freeCash -= spend;
    opened += 1;
  }
  return orders;
}

await runBot({ onBatch });
