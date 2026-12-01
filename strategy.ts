// Momentum strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Pure logic, no I/O: createBot(params) returns an object with onBatch(batch),
// which the entrypoint calls once per replay batch and which a local sweep
// harness can drive directly. The bot reads only the batch it is given
// (events, marks, fills, account) and answers with orders.
//
// Idea: fresh pump.fun curves are mostly noise and chasing their spikes
// buys the top, so the bot buys pullbacks instead -- a curve that has lived
// a little, fallen at least 20% off its recent high, and shows buy flow
// returning in the last few slots. It starts small (0.05 SOL), adds only
// while buy flow stays strong, and exits on a stop loss, a trailing stop
// once the trade is up, a take-profit, a fade in buy flow, or a time limit,
// so losers are cut fast and the rare recovery runner is allowed to run. A
// small probe mechanism keeps the run above the guardrail of 20 distinct
// coins when dip entries alone fall behind pace.
//
// Deterministic by construction: no clock, no randomness, no network, no
// environment reads. Iteration is over insertion-ordered maps fed by the
// batch stream, so two runs on the same data produce the same action log.

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  minRealSol: number;
  maxRealSol: number;
  firstBuySol: number;
  addBuySol: number;
  maxStakeSol: number;
  buySlipBps: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Sell when value reaches cost * (1 + takeProfit); 0 = off. */
  takeProfit: number;
  fadeWindowSlots: number;
  fadeNetSol: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  maxOpen: number;
  maxOrdersPerBatch: number;
  probeSol: number;
  probeAfterSlots: number;
  targetCoins: number;
  targetFills: number;
  paceSlots: number;
  /** Require the newer half of the entry window to beat the older half. */
  accel: boolean;
  /** Smallest buy worth sending (lamports); guardrail round trips need >= 0.01 SOL. */
  minBuyLamports: number;
  /** Entry mode: momentum chases a rising tape; dip buys a pullback with buy
   * flow returning; complete buys mature curves near graduation. */
  mode: "momentum" | "dip" | "complete";
  /** Dip mode: price now at most this share of the window high. */
  dipFromHigh: number;
  /** Dip mode: net buy SOL over the last dipRecentSlots that must be positive. */
  dipRecentSlots: number;
  dipRecentNetSol: number;
  dipRecentBuys: number;
}

export const DEFAULT_PARAMS: Params = {
  // Tuned on the dev window with a local sweep (see the sweep notes in the
  // repo history): dip-buying lost the least (-0.29 SOL over the dev window,
  // max drawdown 0.029) of every family tried -- momentum chasing (-9.9),
  // the house pilot's momentum (-9.4), near-graduation buying (-0.45) and
  // barely trading (-1.85). The dev window is a bloodbath for every active
  // strategy, so the settings below are the most defensive ones that still
  // trade: small stakes, a pullback entry with buy flow returning, and a
  // tight stop, so the bot survives the window and keeps its powder dry
  // for the rare runner on the final window.
  windowSlots: 40,
  minAgeSlots: 200,
  minNetSol: 0.8,
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: 0.08,
  maxPriceUp: 2.0,
  nearHigh: 0.92,
  minRealSol: 2,
  maxRealSol: 80,
  firstBuySol: 0.05,
  addBuySol: 0.05,
  maxStakeSol: 0.15,
  buySlipBps: 300,
  stopLoss: 0.2,
  trailArm: 0.15,
  trail: 0.3,
  takeProfit: 0.4,
  fadeWindowSlots: 40,
  fadeNetSol: -1.0,
  maxHoldSlots: 900,
  cooldownSlots: 600,
  maxEntriesPerMint: 3,
  maxOpen: 5,
  maxOrdersPerBatch: 16,
  probeSol: 0.05,
  probeAfterSlots: 30000,
  targetCoins: 25,
  targetFills: 60,
  paceSlots: 54000,
  accel: true,
  minBuyLamports: 10_000_000,
  mode: "dip",
  dipFromHigh: 0.8,
  dipRecentSlots: 10,
  dipRecentNetSol: 0.5,
  dipRecentBuys: 2,
};

type U64 = string;

export interface TradeEvent {
  event: "TradeEvent";
  mint: string;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  slot: number;
}

export interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  slot: number;
}

export interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}

export type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

export interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  quote_lamports: U64;
  token_amount: U64;
}

export interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}

export interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}

export type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface TapeTrade {
  slot: number;
  price: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface Curve {
  mint: string;
  createdSlot: number;
  completed: boolean;
  tape: TapeTrade[];
  lastPrice: number;
  lastRealSol: number;
  entries: number;
  cooldownUntil: number;
}

const SELL_SLIP_BPS = 10000;

function priceOf(vSol: bigint, vTok: bigint): number {
  if (vTok === 0n) return 0;
  return Number(vSol) / Number(vTok);
}

export function createBot(p: Params = DEFAULT_PARAMS) {
  const curves = new Map<string, Curve>();
  const positions = new Map<string, { cost: bigint; tokens: bigint; peak: bigint; buySlot: number }>();
  const probes = new Set<string>();
  let orderCounter = 0;
  let firstSlot = -1;
  let totalFills = 0;
  const distinctCoins = new Set<string>();

  function nextClientId(prefix: string): string {
    orderCounter += 1;
    return `${prefix}-${orderCounter}`;
  }

  function windowStats(curve: Curve, slot: number, window: number) {
    let netSol = 0;
    let buys = 0;
    const buyers = new Set<string>();
    let startPrice = 0;
    let high = 0;
    let seen = 0;
    for (const t of curve.tape) {
      if (t.slot <= slot - window) continue;
      if (seen === 0) startPrice = t.price;
      seen += 1;
      if (t.price > high) high = t.price;
      netSol += t.buySol - t.sellSol;
      if (t.buySol > 0) {
        buys += 1;
        if (t.buyer) buyers.add(t.buyer);
      }
    }
    return { netSol, buys, buyers: buyers.size, startPrice, high, endPrice: curve.lastPrice, seen };
  }

  // onBatch takes (state, batch) under the kit's Bot interface and (batch)
  // when called directly: the batch is the second argument when present.
  function onBatch(stateOrBatch: unknown, maybeBatch?: Batch): Order[] {
    const batch = maybeBatch ?? (stateOrBatch as Batch);
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: Order[] = [];

    // 1. Fold the chain events into the per-curve tapes.
    for (const ev of batch.events) {
      if (ev.event === "CreateEvent") {
        if (!curves.has(ev.mint)) {
          curves.set(ev.mint, {
            mint: ev.mint,
            createdSlot: ev.slot,
            completed: false,
            tape: [],
            lastPrice: 0,
            lastRealSol: 0,
            entries: 0,
            cooldownUntil: 0,
          });
        }
      } else if (ev.event === "TradeEvent") {
        const curve = curves.get(ev.mint);
        if (!curve) continue;
        const price = priceOf(BigInt(ev.virtual_sol_reserves), BigInt(ev.virtual_token_reserves));
        const sol = Number(BigInt(ev.sol_amount)) / 1e9;
        curve.tape.push({
          slot: ev.slot,
          price,
          buySol: ev.is_buy ? sol : 0,
          sellSol: ev.is_buy ? 0 : sol,
          buyer: ev.is_buy ? ev.user : null,
        });
        if (curve.tape.length > 200) curve.tape.splice(0, curve.tape.length - 200);
        curve.lastPrice = price;
        curve.lastRealSol = Number(BigInt(ev.real_sol_reserves)) / 1e9;
      } else if (ev.event === "CompleteEvent") {
        const curve = curves.get(ev.mint);
        if (curve) curve.completed = true;
      }
    }

    // 2. Marks refresh the latest price for every curve in the universe.
    const markPrice = new Map<string, number>();
    for (const m of batch.marks) {
      const price = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      markPrice.set(m.mint, price);
      const curve = curves.get(m.mint);
      if (curve) {
        curve.lastPrice = price;
        curve.lastRealSol = Number(BigInt(m.real_quote_reserves)) / 1e9;
      }
    }

    // 3. Sync positions from the harness account (authoritative) and fills.
    const held = new Set<string>();
    for (const pos of batch.account.positions) {
      held.add(pos.mint);
      const tokens = BigInt(pos.token_amount);
      const cost = BigInt(pos.cost_lamports);
      const prev = positions.get(pos.mint);
      const price = markPrice.get(pos.mint) ?? 0;
      const value = price > 0 ? BigInt(Math.floor(Number(tokens) * price * 1e9)) : 0n;
      positions.set(pos.mint, {
        cost,
        tokens,
        peak: prev ? (value > prev.peak ? value : prev.peak) : value,
        buySlot: prev ? prev.buySlot : slot,
      });
    }
    for (const mint of [...positions.keys()]) {
      if (!held.has(mint)) positions.delete(mint);
    }
    for (const f of batch.fills) {
      if (f.status === "filled") {
        totalFills += 1;
        distinctCoins.add(f.mint);
      }
    }

    // 4. Exits first: stop loss, trailing stop, fade, time limit, completion.
    for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (orders.length >= p.maxOrdersPerBatch) break;
      const curve = curves.get(mint);
      const price = markPrice.get(mint) ?? curve?.lastPrice ?? 0;
      if (price <= 0 || pos.tokens === 0n) continue;
      const value = BigInt(Math.floor(Number(pos.tokens) * price * 1e9));
      const cost = pos.cost;
      let exit = false;
      if (cost > 0n && value * 1000n < cost * BigInt(Math.round((1 - p.stopLoss) * 1000))) exit = true;
      if (!exit && cost > 0n && value * 1000n >= cost * BigInt(Math.round((1 + p.trailArm) * 1000))) {
        if (value * 1000n < pos.peak * BigInt(Math.round((1 - p.trail) * 1000))) exit = true;
      }
      if (!exit && p.takeProfit > 0 && cost > 0n && value * 1000n >= cost * BigInt(Math.round((1 + p.takeProfit) * 1000))) exit = true;
      if (!exit && curve) {
        const fade = windowStats(curve, slot, p.fadeWindowSlots);
        if (fade.seen >= 3 && fade.netSol < p.fadeNetSol) exit = true;
      }
      if (!exit && slot - pos.buySlot > p.maxHoldSlots) exit = true;
      if (!exit && curve?.completed) exit = true;
      if (exit) {
        orders.push({
          side: "sell",
          client_id: nextClientId("x"),
          mint,
          token_amount: pos.tokens.toString(),
          max_slippage_bps: SELL_SLIP_BPS,
        });
        const c = curves.get(mint);
        if (c) c.cooldownUntil = slot + p.cooldownSlots;
        probes.delete(mint);
      }
    }

    // 5. Probe sells: a probe bought last batch is sold whole as soon as it lands.
    for (const mint of [...probes].sort()) {
      if (orders.length >= p.maxOrdersPerBatch) break;
      const pos = positions.get(mint);
      if (pos && pos.tokens > 0n && !orders.some((o) => o.mint === mint)) {
        orders.push({
          side: "sell",
          client_id: nextClientId("r"),
          mint,
          token_amount: pos.tokens.toString(),
          max_slippage_bps: SELL_SLIP_BPS,
        });
        probes.delete(mint);
      }
    }

    // 6. Entries: momentum buys, strongest net inflow first.
    const cash = BigInt(batch.account.cash_lamports);
    const entries: { mint: string; curve: Curve; stats: ReturnType<typeof windowStats> }[] = [];
    if (positions.size < p.maxOpen) {
      for (const curve of curves.values()) {
        if (orders.length >= p.maxOrdersPerBatch) break;
        if (curve.completed || positions.has(curve.mint)) continue;
        if (slot - curve.createdSlot < p.minAgeSlots) continue;
        if (slot < curve.cooldownUntil) continue;
        if (curve.entries >= p.maxEntriesPerMint) continue;
        if (curve.lastPrice <= 0) continue;
        if (curve.lastRealSol < p.minRealSol || curve.lastRealSol > p.maxRealSol) continue;
        const stats = windowStats(curve, slot, p.windowSlots);
        if (stats.seen < p.minBuys) continue;
        if (p.mode === "dip") {
          // Pullback buy: price well off its window high, but buy flow has
          // returned in the last few slots.
          if (stats.high <= 0 || stats.endPrice > p.dipFromHigh * stats.high) continue;
          // Whole-window net flow must be non-negative: the dump has flushed
          // and buyers have already taken back at least as much as sellers
          // gave up, so this is a turn, not a falling knife.
          if (stats.netSol < 0) continue;
          const recent = windowStats(curve, slot, p.dipRecentSlots);
          if (recent.netSol < p.dipRecentNetSol) continue;
          if (recent.buys < p.dipRecentBuys) continue;
        } else if (p.mode === "complete") {
          // Near-graduation buy: a mature curve with steady inflow, bought
          // for the run into completion, not for a fresh spike.
          if (stats.netSol < p.minNetSol) continue;
          if (stats.buys < p.minBuys) continue;
          if (stats.buyers < p.minBuyers) continue;
          if (stats.startPrice <= 0) continue;
          const up = stats.endPrice / stats.startPrice - 1;
          if (up < 0.02 || up > p.maxPriceUp) continue;
        } else {
          if (stats.netSol < p.minNetSol) continue;
          if (stats.buys < p.minBuys) continue;
          if (stats.buyers < p.minBuyers) continue;
          if (stats.startPrice <= 0) continue;
          const up = stats.endPrice / stats.startPrice - 1;
          if (up < p.minPriceUp || up > p.maxPriceUp) continue;
          if (stats.high > 0 && stats.endPrice < p.nearHigh * stats.high) continue;
          if (p.accel) {
            const mid = slot - p.windowSlots / 2;
            let newer = 0;
            let older = 0;
            for (const t of curve.tape) {
              if (t.slot <= slot - p.windowSlots) continue;
              if (t.slot > mid) newer += t.buySol - t.sellSol;
              else older += t.buySol - t.sellSol;
            }
            if (newer < older) continue;
          }
        }
        entries.push({ mint: curve.mint, curve, stats });
      }
    }
    entries.sort((a, b) => b.stats.netSol - a.stats.netSol);
    for (const { mint, curve } of entries) {
      if (orders.length >= p.maxOrdersPerBatch) break;
      if (positions.size + orders.filter((o) => o.side === "buy").length >= p.maxOpen) break;
      const capLamports = BigInt(Math.floor(curve.lastRealSol * 1e9 * 0.01));
      let size = BigInt(Math.round(p.firstBuySol * 1e9));
      if (size > capLamports) size = capLamports;
      if (size < BigInt(p.minBuyLamports)) continue;
      if (size > cash) continue;
      orders.push({ side: "buy", client_id: nextClientId("b"), mint, quote_lamports: size.toString(), max_slippage_bps: p.buySlipBps });
      curve.entries += 1;
    }

    // 7. Pyramid: add to a position while net inflow over the entry window is still strong.
    for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (orders.length >= p.maxOrdersPerBatch) break;
      if (orders.some((o) => o.mint === mint)) continue;
      const curve = curves.get(mint);
      if (!curve || curve.completed) continue;
      const costSol = Number(pos.cost) / 1e9;
      if (costSol >= p.maxStakeSol) continue;
      const stats = windowStats(curve, slot, p.windowSlots);
      if (stats.netSol < p.minNetSol) continue;
      const capLamports = BigInt(Math.floor(curve.lastRealSol * 1e9 * 0.01));
      let size = BigInt(Math.round(p.addBuySol * 1e9));
      const remaining = BigInt(Math.round((p.maxStakeSol - costSol) * 1e9));
      if (size > remaining) size = remaining;
      if (size > capLamports) size = capLamports;
      if (size < BigInt(p.minBuyLamports)) continue;
      if (size > cash) continue;
      orders.push({ side: "buy", client_id: nextClientId("a"), mint, quote_lamports: size.toString(), max_slippage_bps: p.buySlipBps });
    }

    // 8. Guardrail probes: if the run is far along but short of the 20-coin
    // minimum, buy a tiny probe of the most liquid fresh curve and sell it
    // as soon as it lands (step 5), banking a cheap round trip.
    const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;
    if (elapsed > p.probeAfterSlots && orders.length < p.maxOrdersPerBatch) {
      const pace = elapsed / p.paceSlots;
      const coinsBehind = distinctCoins.size < Math.min(p.targetCoins, p.targetCoins * pace);
      const fillsBehind = totalFills < Math.min(p.targetFills, p.targetFills * pace);
      if ((coinsBehind || fillsBehind) && positions.size < p.maxOpen) {
        let best: Curve | null = null;
        let bestVol = 0;
        for (const curve of curves.values()) {
          if (curve.completed || positions.has(curve.mint) || probes.has(curve.mint)) continue;
          if (slot - curve.createdSlot < p.minAgeSlots) continue;
          const stats = windowStats(curve, slot, p.windowSlots);
          if (stats.netSol > bestVol && stats.buys >= 2) {
            bestVol = stats.netSol;
            best = curve;
          }
        }
        if (best) {
          const capLamports = BigInt(Math.floor(best.lastRealSol * 1e9 * 0.01));
          let size = BigInt(Math.round(p.probeSol * 1e9));
          if (size > capLamports) size = capLamports;
          if (size >= BigInt(p.minBuyLamports) && size <= cash) {
            orders.push({ side: "buy", client_id: nextClientId("q"), mint: best.mint, quote_lamports: size.toString(), max_slippage_bps: p.buySlipBps });
            probes.add(best.mint);
          }
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
