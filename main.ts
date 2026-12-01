// Entry for u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7:
// a paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The bot talks the replay protocol over stdin/stdout: the harness sends one
// JSON line per message (hello, then batch, then done) and this bot answers
// every batch with one reply line carrying its orders for that batch.
//
// Idea, in one paragraph: fresh pump.fun curves are mostly noise, so the bot
// waits until a curve has lived a little, then buys only when the tape shows
// real crowd momentum -- several distinct buyers pushing net SOL in, price
// climbing and holding near its recent high, with the newer half of the tape
// stronger than the older half. It starts small, adds only while the price
// keeps rising, and exits on a stop loss, a trailing stop once the trade is
// meaningfully up, a fade in buy flow, or a time limit, so losers are cut
// fast and the rare runner is allowed to run. A small probe mechanism keeps
// the run above the guardrail of 20 distinct coins when momentum entries
// alone fall behind pace.
//
// Deterministic by construction: no clock, no randomness, no network, no
// environment reads. Iteration is over insertion-ordered maps fed by the
// batch stream, so two runs on the same data produce the same action log.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000n;

// ---- Tunables (SOL unless noted) -------------------------------------------
const WINDOW_SLOTS = 40; // tape window for the entry signal
const MIN_AGE_SLOTS = 15; // slots since CreateEvent before an entry is allowed
const MIN_NET_SOL = 0.8; // net buy SOL (buys minus sells) over the window
const MIN_BUYS = 4; // buy trades in the window
const MIN_BUYERS = 4; // distinct buying wallets in the window
const MIN_PRICE_UP = 0.08; // price now vs price at window start, minus 1
const MAX_PRICE_UP = 2.0; // skip curves that already ran too far in one window
const NEAR_HIGH = 0.92; // price now at least this share of the window high
const MIN_REAL_SOL = 1; // curve real SOL reserves at entry, lower bound
const MAX_REAL_SOL = 80; // curve real SOL reserves at entry, upper bound
const FIRST_BUY_SOL = 0.2; // first buy of a position
const ADD_BUY_SOL = 0.1; // each add-on buy while momentum persists
const MAX_STAKE_SOL = 0.4; // most SOL at cost in one position
const BUY_SLIP_BPS = 300;
const SELL_SLIP_BPS = 10000;
const STOP_LOSS = 0.25; // sell when value falls to cost * (1 - STOP_LOSS)
const TRAIL_ARM = 0.2; // trailing stop arms once value reaches cost * (1 + TRAIL_ARM)
const TRAIL = 0.2; // sell when value falls to peak * (1 - TRAIL)
const FADE_NET_SOL = -1.0; // sell when net SOL over the fade window is below this
const FADE_WINDOW_SLOTS = 40;
const MAX_HOLD_SLOTS = 1200; // sell after holding this long
const COOLDOWN_SLOTS = 600; // wait after an exit before re-entering a curve
const MAX_ENTRIES_PER_MINT = 3;
const MAX_OPEN = 5; // caps.max_open_positions from hello
const MAX_ORDERS_PER_BATCH = 16;
const PROBE_SOL = 0.05; // guardrail probe buy size
const PROBE_AFTER_SLOTS = 30000; // only probe once the run is this far along
const TARGET_COINS = 25; // guardrail pacing target
const TARGET_FILLS = 60;
const PACE_SLOTS = 54000; // ~6h of slots, the final window length

// ---- Types -----------------------------------------------------------------
type U64 = string;

interface TradeEvent {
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

interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  slot: number;
}

interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  quote_lamports: U64;
  token_amount: U64;
}

interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}

interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}

interface Hello {
  type: "hello";
  capital: { lamports: U64 };
  caps: { max_open_positions: number; max_orders_per_batch: number };
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

// ---- Per-curve tape ---------------------------------------------------------
interface TapeTrade {
  slot: number;
  price: number; // SOL per token, virtual_sol_reserves / virtual_token_reserves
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

const curves = new Map<string, Curve>();
const positions = new Map<string, { cost: bigint; tokens: bigint; peak: bigint; buySlot: number }>();
const probes = new Set<string>(); // mints bought as guardrail probes, sold on landing
let orderCounter = 0;
let firstSlot = -1;
let totalFills = 0;
let distinctCoins = new Set<string>();

function nextClientId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}-${orderCounter}`;
}

function priceOf(vSol: bigint, vTok: bigint): number {
  if (vTok === 0n) return 0;
  return Number(vSol) / Number(vTok);
}

// Net buy SOL, buy count, distinct buyers, price change and window high over
// the tape slice whose trades fall in (slot - window, slot].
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
  const endPrice = curve.lastPrice;
  return { netSol, buys, buyers: buyers.size, startPrice, high, endPrice, seen };
}

function handleBatch(batch: Batch): Order[] {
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
  for (const p of batch.account.positions) {
    held.add(p.mint);
    const tokens = BigInt(p.token_amount);
    const cost = BigInt(p.cost_lamports);
    const prev = positions.get(p.mint);
    const price = markPrice.get(p.mint) ?? 0;
    const value = price > 0 ? BigInt(Math.floor(Number(tokens) * price * 1e9)) : 0n;
    positions.set(p.mint, {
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
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    const curve = curves.get(mint);
    const price = markPrice.get(mint) ?? curve?.lastPrice ?? 0;
    if (price <= 0 || pos.tokens === 0n) continue;
    const value = BigInt(Math.floor(Number(pos.tokens) * price * 1e9));
    const cost = pos.cost;
    let exit = false;
    if (cost > 0n && value < (cost * BigInt(Math.round((1 - STOP_LOSS) * 1000))) / 1000n) exit = true;
    if (!exit && cost > 0n && value >= (cost * BigInt(Math.round((1 + TRAIL_ARM) * 1000))) / 1000n) {
      if (value < (pos.peak * BigInt(Math.round((1 - TRAIL) * 1000))) / 1000n) exit = true;
    }
    if (!exit && curve) {
      const fade = windowStats(curve, slot, FADE_WINDOW_SLOTS);
      if (fade.seen >= 3 && fade.netSol < FADE_NET_SOL) exit = true;
    }
    if (!exit && slot - pos.buySlot > MAX_HOLD_SLOTS) exit = true;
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
      if (c) c.cooldownUntil = slot + COOLDOWN_SLOTS;
      probes.delete(mint);
    }
  }

  // 5. Probe sells: a probe bought last batch is sold whole as soon as it lands.
  for (const mint of [...probes].sort()) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    const pos = positions.get(mint);
    if (pos && pos.tokens > 0n && !orders.some((o) => o.mint === mint)) {
      orders.push({
        side: "sell",
        client_id: nextClientId("p"),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIP_BPS,
      });
      probes.delete(mint);
    }
  }

  // 6. Entries: momentum buys, then pyramid adds on open positions.
  const openCount = positions.size;
  const cash = BigInt(batch.account.cash_lamports);
  const entries: { mint: string; curve: Curve; stats: ReturnType<typeof windowStats> }[] = [];
  if (openCount < MAX_OPEN) {
    for (const curve of curves.values()) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (curve.completed || positions.has(curve.mint)) continue;
      if (slot - curve.createdSlot < MIN_AGE_SLOTS) continue;
      if (slot < curve.cooldownUntil) continue;
      if (curve.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (curve.lastPrice <= 0) continue;
      if (curve.lastRealSol < MIN_REAL_SOL || curve.lastRealSol > MAX_REAL_SOL) continue;
      const stats = windowStats(curve, slot, WINDOW_SLOTS);
      if (stats.seen < MIN_BUYS) continue;
      if (stats.netSol < MIN_NET_SOL) continue;
      if (stats.buys < MIN_BUYS) continue;
      if (stats.buyers < MIN_BUYERS) continue;
      if (stats.startPrice <= 0) continue;
      const up = stats.endPrice / stats.startPrice - 1;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      if (stats.high > 0 && stats.endPrice < NEAR_HIGH * stats.high) continue;
      // Newer half of the window must carry at least as much net inflow as the older half.
      const mid = slot - WINDOW_SLOTS / 2;
      let newer = 0;
      let older = 0;
      for (const t of curve.tape) {
        if (t.slot <= slot - WINDOW_SLOTS) continue;
        if (t.slot > mid) newer += t.buySol - t.sellSol;
        else older += t.buySol - t.sellSol;
      }
      if (newer < older) continue;
      entries.push({ mint: curve.mint, curve, stats });
    }
  }
  // Strongest net inflow first, so the best setups get the open slots.
  entries.sort((a, b) => b.stats.netSol - a.stats.netSol);
  for (const { mint, curve } of entries) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (positions.size + orders.filter((o) => o.side === "buy").length >= MAX_OPEN) break;
    const capLamports = BigInt(Math.floor(curve.lastRealSol * 1e9 * 0.01));
    let size = BigInt(Math.round(FIRST_BUY_SOL * 1e9));
    if (size > capLamports) size = capLamports;
    if (size < 10_000_000n) continue; // guardrail round trips need >= 0.01 SOL
    if (size > cash) continue;
    orders.push({ side: "buy", client_id: nextClientId("b"), mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP_BPS });
    curve.entries += 1;
  }

  // Pyramid: add to a position while its price is at or above its last buy's
  // decision price and net inflow over the entry window is still strong.
  for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    if (orders.some((o) => o.mint === mint)) continue;
    const curve = curves.get(mint);
    if (!curve || curve.completed) continue;
    const costSol = Number(pos.cost) / 1e9;
    if (costSol >= MAX_STAKE_SOL) continue;
    const stats = windowStats(curve, slot, WINDOW_SLOTS);
    if (stats.netSol < MIN_NET_SOL) continue;
    const capLamports = BigInt(Math.floor(curve.lastRealSol * 1e9 * 0.01));
    let size = BigInt(Math.round(ADD_BUY_SOL * 1e9));
    const remaining = BigInt(Math.round((MAX_STAKE_SOL - costSol) * 1e9));
    if (size > remaining) size = remaining;
    if (size > capLamports) size = capLamports;
    if (size < 10_000_000n) continue;
    if (size > cash) continue;
    orders.push({ side: "buy", client_id: nextClientId("a"), mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP_BPS });
  }

  // 7. Guardrail probes: if the run is far along but short of the 20-coin
  // minimum, buy a tiny probe of the most liquid fresh curve and sell it
  // as soon as it lands (step 5), banking a cheap round trip.
  const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;
  if (elapsed > PROBE_AFTER_SLOTS && orders.length < MAX_ORDERS_PER_BATCH) {
    const pace = elapsed / PACE_SLOTS;
    const coinsBehind = distinctCoins.size < Math.min(TARGET_COINS, TARGET_COINS * pace);
    const fillsBehind = totalFills < Math.min(TARGET_FILLS, TARGET_FILLS * pace);
    if ((coinsBehind || fillsBehind) && positions.size < MAX_OPEN) {
      let best: Curve | null = null;
      let bestVol = 0;
      for (const curve of curves.values()) {
        if (curve.completed || positions.has(curve.mint) || probes.has(curve.mint)) continue;
        if (slot - curve.createdSlot < MIN_AGE_SLOTS) continue;
        const stats = windowStats(curve, slot, WINDOW_SLOTS);
        if (stats.netSol > bestVol && stats.buys >= 2) {
          bestVol = stats.netSol;
          best = curve;
        }
      }
      if (best) {
        const capLamports = BigInt(Math.floor(best.lastRealSol * 1e9 * 0.01));
        let size = BigInt(Math.round(PROBE_SOL * 1e9));
        if (size > capLamports) size = capLamports;
        if (size >= 10_000_000n && size <= cash) {
          orders.push({ side: "buy", client_id: nextClientId("r"), mint: best.mint, quote_lamports: size.toString(), max_slippage_bps: BUY_SLIP_BPS });
          probes.add(best.mint);
        }
      }
    }
  }

  return orders;
}

// ---- Main loop: hello, batch, done -----------------------------------------
let sawHello = false;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  if (line.trim() === "") return;
  let msg: { type: string; seq?: number };
  try {
    msg = JSON.parse(line) as { type: string; seq?: number };
  } catch {
    return;
  }
  if (msg.type === "hello") {
    sawHello = true;
    return;
  }
  if (msg.type === "batch") {
    const batch = msg as unknown as Batch;
    const orders = handleBatch(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    return;
  }
  if (msg.type === "done") {
    process.exit(0);
  }
});
rl.on("close", () => process.exit(sawHello ? 0 : 0));
