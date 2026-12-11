// pump-fun-paper-sprint — a deterministic paper-trading bot for make.fun's
// pumpfun-replay/v2 harness (Pump.fun 6h Paper Sprint).
//
// Protocol (agent-fun/replay/v2), implemented here from scratch on stdin/stdout:
//   harness -> bot : one JSON line per message: hello, batch, done.
//   bot -> harness : exactly one JSON reply line per batch: {type:'reply', seq, orders}.
// No network, no clock, no Math.random: every decision is a pure function of the
// messages seen so far, so two runs produce byte-identical action logs.
//
// Strategy — "early momentum snipe with fast exits":
//   * Most pump.fun coins die within minutes; a few run 10-100x. The edge is to
//     take many small, early, diversified shots and cut losers fast.
//   * ENTRY (snipe): a young curve (3-60 trades) whose price rose >= 5% over its
//     last 5 trades with net buy flow, and whose real SOL reserve is big enough
//     that the 1%-of-reserve size cap still allows a >= 0.02 SOL buy.
//   * ENTRY (breakout): an established curve (>= 15 trades) up >= 30% over its
//     last 20 trades on net buy flow, with >= 10 SOL real reserves.
//   * Sizing: 0.05 SOL per snipe, 0.10 SOL per breakout, capped by the harness's
//     per-mint size cap (1% of real SOL reserve) and by free cash. At most 5 open
//     positions (the harness cap) and at most 2 new buys per batch.
//   * EXIT (whole position, no partials): take profit +50%, stop loss -25%,
//     trailing stop 15% below the peak once the peak is +20%, time exit after
//     3600 slots (~24 min) if not in profit, hard exit after 7200 slots.
//     A 900-slot cooldown after selling a mint prevents immediate re-entry.
//   * Guardrail awareness: every buy is >= 0.012 SOL so each round trip clears
//     the 0.01 SOL minimum, and the bot keeps rotating so it trades far more
//     than the 20 distinct mints the minimum bar requires.
//
// Fees are heavy here (~1.25% curve fees per side plus ~0.000105 SOL tx fee
// per order, plus a ~2% failed-tx rate), so small buys need a real move to
// profit — hence the fast stop-loss and the insistence on visible buy flow
// before any entry.

const PROTOCOL = "agent-fun/replay/v2";
const LAMPORTS_PER_SOL = 1_000_000_000n;

// --- strategy parameters (all in SOL / slots / ratios; tune only here) ---
const SNIPE_SIZE = 50_000_000n; // 0.05 SOL
const BREAKOUT_SIZE = 100_000_000n; // 0.10 SOL
const MIN_BUY = 12_000_000n; // 0.012 SOL, safely above the 0.01 SOL round-trip bar
const EARLY_MAX_TRADES = 5;
const EARLY_MIN_FLOW_SOL = 0.5;
const EARLY_SIZE = 20_000_000n; // 0.02 SOL
const EARLY_MIN_REAL_SOL = 1;
const MAX_NEW_BUYS_PER_BATCH = 2;
const SNIPE_MIN_TRADES = 3;
const SNIPE_MAX_TRADES = 60;
const SNIPE_MOMENTUM_5 = 0.05; // +5% over the last 5 trades
const SNIPE_MIN_REAL_SOL = 2; // real SOL reserve, so the 1% cap >= 0.02 SOL
const BREAKOUT_MIN_TRADES = 15;
const BREAKOUT_MOMENTUM_20 = 0.3; // +30% over the last 20 trades
const BREAKOUT_MIN_REAL_SOL = 10;
const TAKE_PROFIT = 1.5; // +50%
const STOP_LOSS = 0.75; // -25%
const TRAIL_TRIGGER = 1.02; // trailing stop arms once peak is +2%
const TRAIL_DROP = 0.97; // sell at 3% below the peak
const STALE_SLOTS = 3600; // ~24 min: exit if not in profit
const HARD_HOLD_SLOTS = 7200; // ~48 min: exit no matter what
const REENTRY_COOLDOWN_SLOTS = 900; // ~6 min after selling a mint
const HISTORY_LEN = 40; // trades of price/flow history kept per mint
const SLIPPAGE_BPS = 500; // 5%

// ---------------------------------------------------------------- types

type U64 = string;

interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface ChainEvent {
  event: "TradeEvent" | "CreateEvent" | "CompleteEvent";
  mint: string;
  slot: number;
  // TradeEvent fields (present on trades only)
  sol_amount?: U64;
  is_buy?: boolean;
  virtual_sol_reserves?: U64;
  virtual_token_reserves?: U64;
  real_sol_reserves?: U64;
  real_token_reserves?: U64;
  virtual_quote_reserves?: U64;
  // CreateEvent fields
  virtual_token_reserves?: U64;
}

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
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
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

interface Done {
  type: "done";
  seq: number;
  reason: string;
  account: { cash_lamports: U64; positions: Position[] };
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------- per-mint state

interface Curve {
  mint: string;
  createdSlot: number | null;
  vToken: bigint;
  vQuote: bigint;
  rToken: bigint;
  rQuote: bigint;
  reservesSlot: number;
  trades: number;
  complete: boolean;
  /** Last <= HISTORY_LEN trade prices, SOL per token, oldest first. */
  prices: number[];
  /** Last <= HISTORY_LEN signed SOL flows (+buy / -sell), oldest first. */
  flows: number[];
  lastTradeSlot: number;
}

interface TrackedPosition {
  mint: string;
  entryPrice: number; // lamports per token actually paid (quote / tokens on the fill)
  peakPrice: number;
  entrySlot: number;
}

interface PendingBuy {
  mint: string;
  decidedSlot: number;
  quoteLamports: bigint;
}

// ---------------------------------------------------------------- bot state

let hello: Hello | null = null;
let cash = 0n;
let seq = -1;
let slot = -1;
const curves = new Map<string, Curve>();
const positions = new Map<string, TrackedPosition>(); // by mint, from fills
const heldTokens = new Map<string, bigint>(); // mint -> tokens, from account
const pendingBuys = new Map<string, PendingBuy>(); // client_id -> buy
const pendingSells = new Set<string>(); // mints with a sell in flight
const lastExitSlot = new Map<string, number>(); // mint -> slot of last sell
let orderCounter = 1;

function nextClientId(prefix: string): string {
  return `${prefix}${orderCounter++}`;
}

function txFee(): bigint {
  if (hello === null) return 0n;
  return BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
}

/** Current mark price of a curve, SOL per token, or null when unknown. */
function priceOf(c: Curve): number | null {
  if (c.vToken <= 0n || c.vQuote <= 0n) return null;
  return Number(c.vQuote) / Number(c.vToken);
}

function realSolOf(c: Curve): number {
  return Number(c.rQuote) / 1e9;
}

/** The harness size cap for buys on this mint this batch (1% of real reserve). */
function maxBuyLamports(c: Curve): bigint {
  if (hello === null || c.complete) return 0n;
  return (c.rQuote * BigInt(hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
}

function getCurve(mint: string, slotNow: number): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      vToken: 0n,
      vQuote: 0n,
      rToken: 0n,
      rQuote: 0n,
      reservesSlot: slotNow,
      trades: 0,
      complete: false,
      prices: [],
      flows: [],
      lastTradeSlot: slotNow,
    };
    curves.set(mint, c);
  }
  return c;
}

function pushHistory(c: Curve, price: number, flowSol: number): void {
  c.prices.push(price);
  c.flows.push(flowSol);
  if (c.prices.length > HISTORY_LEN) c.prices.shift();
  if (c.flows.length > HISTORY_LEN) c.flows.shift();
}

/** Price n trades ago (n=0 is the latest); null when not enough history. */
function priceAgo(c: Curve, n: number): number | null {
  const i = c.prices.length - 1 - n;
  return i >= 0 ? c.prices[i] : null;
}

/** Net signed SOL flow over the last k trades. */
function netFlow(c: Curve, k: number): number {
  let sum = 0;
  const start = Math.max(0, c.flows.length - k);
  for (let i = start; i < c.flows.length; i++) sum += c.flows[i];
  return sum;
}

/** Free cash after reserving for pending buys and their tx fees. */
function freeCash(): bigint {
  let free = cash;
  for (const p of pendingBuys.values()) free -= p.quoteLamports + txFee();
  return free;
}

/** Mints held plus mints with a buy pending: what counts against the position cap. */
function committedCount(): number {
  const mints = new Set<string>(heldTokens.keys());
  for (const p of pendingBuys.values()) mints.add(p.mint);
  return mints.size;
}

// ---------------------------------------------------------------- batch processing

function applyFills(fills: Fill[]): void {
  for (const f of fills) {
    if (f.side === "buy") {
      const p = pendingBuys.get(f.client_id);
      pendingBuys.delete(f.client_id);
      if (f.status === "filled" && p !== undefined) {
        const tokens = BigInt(f.token_amount);
        const quote = BigInt(f.quote_lamports);
        if (tokens > 0n && quote > 0n) {
          // Entry price in the same units as priceOf(): lamports per token.
          const entry = Number(quote) / Number(tokens);
          positions.set(f.mint, {
            mint: f.mint,
            entryPrice: entry,
            peakPrice: entry,
            entrySlot: p.decidedSlot,
          });
        }
      }
    } else {
      // A sell resolved (filled, rejected or failed): the mint is free to
      // re-decide next batch either way.
      pendingSells.delete(f.mint);
      if (f.status === "filled") lastExitSlot.set(f.mint, f.slot);
    }
  }
}

function applyAccount(account: Batch["account"]): void {
  cash = BigInt(account.cash_lamports);
  heldTokens.clear();
  const live = new Set<string>();
  for (const p of account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) {
      heldTokens.set(p.mint, tokens);
      live.add(p.mint);
      // A position the harness opened for us (e.g. after a restart of the
      // fill stream) with no tracked entry: seed it from cost basis.
      if (!positions.has(p.mint)) {
        const cost = BigInt(p.cost_lamports);
        const entry = cost > 0n ? Number(cost) / Number(tokens) : 0;
        positions.set(p.mint, { mint: p.mint, entryPrice: entry, peakPrice: entry, entrySlot: slot });
      }
    }
  }
  // Drop tracking for mints no longer held and with no buy pending.
  for (const mint of [...positions.keys()]) {
    if (!live.has(mint) && ![...pendingBuys.values()].some((p) => p.mint === mint)) {
      positions.delete(mint);
    }
  }
}

function applyMarks(marks: Mark[]): void {
  for (const m of marks) {
    const c = curves.get(m.mint);
    if (c === undefined || m.slot < c.reservesSlot) continue;
    c.vToken = BigInt(m.virtual_token_reserves);
    c.vQuote = BigInt(m.virtual_quote_reserves);
    c.rToken = BigInt(m.real_token_reserves);
    c.rQuote = BigInt(m.real_quote_reserves);
    c.reservesSlot = m.slot;
  }
}

function applyEvents(events: ChainEvent[]): void {
  for (const e of events) {
    if (e.event === "CreateEvent") {
      const c = getCurve(e.mint, e.slot);
      c.createdSlot = e.slot;
      c.vToken = BigInt(e.virtual_token_reserves ?? "0");
      c.vQuote = BigInt(e.virtual_quote_reserves ?? "0");
      c.rToken = BigInt(e.real_token_reserves ?? "0");
      c.rQuote = 0n;
      c.reservesSlot = e.slot;
    } else if (e.event === "TradeEvent") {
      const c = getCurve(e.mint, e.slot);
      c.vToken = BigInt(e.virtual_token_reserves ?? "0");
      c.vQuote = BigInt(e.virtual_quote_reserves ?? "0");
      c.rToken = BigInt(e.real_token_reserves ?? "0");
      c.rQuote = BigInt(e.real_quote_reserves ?? "0");
      c.reservesSlot = e.slot;
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const price = priceOf(c);
      const sol = Number(BigInt(e.sol_amount ?? "0")) / 1e9;
      if (price !== null) pushHistory(c, price, e.is_buy === true ? sol : -sol);
    } else {
      const c = getCurve(e.mint, e.slot);
      c.complete = true;
    }
  }
}

/** Drop curves that are stale, unheld and untraded to bound memory. */
function pruneCurves(): void {
  if (curves.size < 20000) return;
  for (const [mint, c] of curves) {
    if (!heldTokens.has(mint) && slot - c.lastTradeSlot > 20000) curves.delete(mint);
  }
}

// ---------------------------------------------------------------- decisions

function decideExits(orders: Order[]): void {
  for (const [mint, pos] of positions) {
    const tokens = heldTokens.get(mint);
    if (tokens === undefined || tokens <= 0n) continue;
    if (pendingSells.has(mint)) continue;
    const c = curves.get(mint);
    if (c === undefined || c.complete) continue;
    const price = priceOf(c);
    if (price === null || price <= 0 || pos.entryPrice <= 0) continue;

    if (price > pos.peakPrice) pos.peakPrice = price;
    const ret = price / pos.entryPrice;
    const age = slot - pos.entrySlot;

    let sell = false;
    if (ret >= TAKE_PROFIT) sell = true; // take profit +50%
    else if (ret <= STOP_LOSS) sell = true; // stop loss -25%
    else if (pos.peakPrice >= pos.entryPrice * TRAIL_TRIGGER && price <= pos.peakPrice * TRAIL_DROP) {
      sell = true; // trailing stop: 15% off the peak
    } else if (age >= HARD_HOLD_SLOTS) sell = true; // hard time exit
    else if (age >= STALE_SLOTS && ret < 1.1) sell = true; // stale and flat

    if (sell) {
      const id = nextClientId("s");
      orders.push({ side: "sell", client_id: id, mint, token_amount: tokens.toString(), max_slippage_bps: SLIPPAGE_BPS });
      pendingSells.add(mint);
    }
  }
}

interface BuyCandidate {
  mint: string;
  size: bigint;
  score: number; // momentum, higher first
}

function decideEntries(orders: Order[]): void {
  if (hello === null) return;
  const cap = hello.caps.max_open_positions;
  const candidates: BuyCandidate[] = [];
  const pendingBuyMints = new Set<string>();
  for (const p of pendingBuys.values()) pendingBuyMints.add(p.mint);

  for (const c of curves.values()) {
    if (c.complete || c.trades < SNIPE_MIN_TRADES) continue;
    // Momentum only changes on trades: a curve silent for 300 slots cannot
    // be a fresh entry, and skipping it keeps the per-batch scan bounded.
    if (slot - c.lastTradeSlot > 300) continue;
    if (heldTokens.has(c.mint) || pendingSells.has(c.mint)) continue;
    if (pendingBuyMints.has(c.mint)) continue;
    const lastExit = lastExitSlot.get(c.mint);
    if (lastExit !== undefined && slot - lastExit < REENTRY_COOLDOWN_SLOTS) continue;

    const price = priceOf(c);
    if (price === null || price <= 0) continue;
    const flow10 = netFlow(c, 10);
    if (flow10 <= 0) continue; // no net buy flow, no entry

    const p5 = priceAgo(c, 5);
    const mom5 = p5 !== null && p5 > 0 ? price / p5 - 1 : 0;

    // Early snipe: first few trades, fresh buy flow, price barely moved yet.
    // Score 1.0 so these are picked before momentum-chasing entries.
    // Require at least 3 separate buy trades: broad early interest, not one whale.
    const recentBuys = c.flows.slice(-5).filter((f) => f > 0).length;
    if (c.trades <= EARLY_MAX_TRADES && recentBuys >= 3 && netFlow(c, 5) >= EARLY_MIN_FLOW_SOL && realSolOf(c) >= EARLY_MIN_REAL_SOL) {
      const size = EARLY_SIZE < maxBuyLamports(c) ? EARLY_SIZE : maxBuyLamports(c);
      if (size >= MIN_BUY) candidates.push({ mint: c.mint, size, score: 1.0 });
      continue;
    }

    // Snipe: young coin, early momentum, enough real reserve for a >= 0.02 SOL buy.
    if (c.trades <= SNIPE_MAX_TRADES && mom5 >= SNIPE_MOMENTUM_5 && realSolOf(c) >= SNIPE_MIN_REAL_SOL) {
      const size = SNIPE_SIZE < maxBuyLamports(c) ? SNIPE_SIZE : maxBuyLamports(c);
      if (size >= MIN_BUY) candidates.push({ mint: c.mint, size, score: mom5 });
      continue;
    }

    // Breakout: established coin with a strong sustained run.
    if (c.trades >= BREAKOUT_MIN_TRADES && realSolOf(c) >= BREAKOUT_MIN_REAL_SOL) {
      const p20 = priceAgo(c, 20);
      const mom20 = p20 !== null && p20 > 0 ? price / p20 - 1 : 0;
      if (mom20 >= BREAKOUT_MOMENTUM_20) {
        const size = BREAKOUT_SIZE < maxBuyLamports(c) ? BREAKOUT_SIZE : maxBuyLamports(c);
        if (size >= MIN_BUY) candidates.push({ mint: c.mint, size, score: mom20 });
      }
    }
  }

  // Strongest momentum first; at most 2 new buys per batch.
  candidates.sort((a, b) => b.score - a.score);
  let bought = 0;
  for (const cand of candidates) {
    if (bought >= MAX_NEW_BUYS_PER_BATCH) break;
    if (committedCount() >= cap) break;
    if (orders.length >= (hello?.caps.max_orders_per_batch ?? 16)) break;
    const need = cand.size + txFee();
    if (freeCash() < need) continue;
    const id = nextClientId("b");
    orders.push({ side: "buy", client_id: id, mint: cand.mint, quote_lamports: cand.size.toString(), max_slippage_bps: SLIPPAGE_BPS });
    pendingBuys.set(id, { mint: cand.mint, decidedSlot: slot, quoteLamports: cand.size });
    bought++;
  }
}

function decideBatch(batch: Batch): Order[] {
  seq = batch.seq;
  slot = batch.slot;
  applyFills(batch.fills);
  applyAccount(batch.account);
  applyMarks(batch.marks);
  applyEvents(batch.events);
  pruneCurves();

  const orders: Order[] = [];
  decideExits(orders);
  decideEntries(orders);
  return orders;
}

// ---------------------------------------------------------------- wire loop

async function main(): Promise<void> {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin as AsyncIterable<string>) {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line.trim() !== "") handleLine(line);
      nl = buffer.indexOf("\n");
    }
  }
  if (buffer.trim() !== "") handleLine(buffer.trim());
  if (hello === null) {
    console.error("no hello received; exiting");
    process.exit(1);
  }
}

function handleLine(line: string): void {
  let msg: { type?: unknown };
  try {
    msg = JSON.parse(line) as { type?: unknown };
  } catch {
    console.error(`ignoring non-JSON input line: ${line.slice(0, 80)}`);
    return;
  }
  if (msg.type === "hello") {
    const h = msg as unknown as Hello;
    if (h.protocol !== PROTOCOL) {
      console.error(`unsupported protocol: ${String(h.protocol)}`);
      process.exit(1);
    }
    hello = h;
    cash = BigInt(h.capital.lamports);
    console.error(`hello: capital ${h.capital.lamports} lamports, max positions ${h.caps.max_open_positions}`);
  } else if (msg.type === "batch") {
    if (hello === null) {
      console.error("batch before hello");
      process.exit(1);
    }
    const batch = msg as unknown as Batch;
    const orders = decideBatch(batch);
    process.stdout.write(`${JSON.stringify({ type: "reply", seq: batch.seq, orders })}\n`);
    if (batch.seq % 5000 === 0) {
      console.error(
        `seq ${batch.seq} slot ${batch.slot} cash ${cash} positions ${heldTokens.size} curves ${curves.size} orders ${orders.length}`,
      );
    }
  } else if (msg.type === "done") {
    const done = msg as unknown as Done;
    const finalCash = BigInt(done.account.cash_lamports);
    const start = hello !== null ? BigInt(hello.capital.lamports) : 0n;
    console.error(
      `done (${done.reason}): final cash ${finalCash} lamports, net PnL ${finalCash - start} lamports, ` +
        `open positions ${done.account.positions.length}, batches ${seq + 1}`,
    );
    process.exit(0);
  } else {
    console.error(`unknown message type: ${String(msg.type)}`);
  }
}

main().catch((err: unknown) => {
  console.error(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
