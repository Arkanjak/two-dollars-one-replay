import * as readline from "node:readline";

const MIN_BUY = 10000000n;
const PRIMARY_BASE = 200000000n;
const FILLER_BASE = 20000000n;
const SLIPPAGE_BPS = 800;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;

type Trade = { slot: number; isBuy: boolean; user: string; sol: number };
type PricePoint = { slot: number; price: number };
type MintState = {
  createdSlot: number;
  completed: boolean;
  price: number;
  peak: number;
  realSol: bigint;
  points: PricePoint[];
  trades: Trade[];
  lastExitSlot: number;
  roundTripped: boolean;
};
type PositionState = {
  entryPrice: number;
  entrySlot: number;
  kind: "primary" | "filler";
};
type PendingBuy = { mint: string; kind: "primary" | "filler"; price: number };

const mints = new Map<string, MintState>();
const positions = new Map<string, PositionState>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingSellMints = new Set<string>();
const pendingBuyMints = new Set<string>();

let firstSlot = -1;
let roundTrips = 0;
let orderCounter = 0;
let peakEquity = 0;

function toBig(value: unknown): bigint {
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return BigInt(Math.floor(value));
  return 0n;
}

function priceFromReserves(vSol: bigint, vTok: bigint): number {
  if (vTok <= 0n || vSol <= 0n) return 0;
  return Number(vSol) / Number(vTok);
}

function stateFor(mint: string, slot: number): MintState {
  let st = mints.get(mint);
  if (!st) {
    st = {
      createdSlot: slot,
      completed: false,
      price: 0,
      peak: 0,
      realSol: 0n,
      points: [],
      trades: [],
      lastExitSlot: -1000000,
      roundTripped: false,
    };
    mints.set(mint, st);
  }
  return st;
}

function recordPrice(st: MintState, slot: number, price: number): void {
  if (!(price > 0) || !Number.isFinite(price)) return;
  st.price = price;
  if (price > st.peak) st.peak = price;
  const last = st.points[st.points.length - 1];
  if (last && last.slot === slot) {
    last.price = price;
  } else {
    st.points.push({ slot, price });
  }
  const cutoff = slot - 900;
  let drop = 0;
  while (drop < st.points.length - 1 && st.points[drop + 1].slot <= cutoff) drop++;
  if (drop > 0) st.points.splice(0, drop);
}

function momentum300(st: MintState, slot: number): number {
  if (!(st.price > 0) || st.points.length === 0) return 0;
  const target = slot - 300;
  let ref = st.points[0].price;
  for (const p of st.points) {
    if (p.slot <= target) ref = p.price;
    else break;
  }
  if (!(ref > 0)) return 0;
  return st.price / ref;
}

function windowStats(st: MintState, slot: number): { buyers180: number; topShare: number; buy60: number; sell60: number } {
  const buyerSol = new Map<string, number>();
  let buyTotal180 = 0;
  let buy60 = 0;
  let sell60 = 0;
  for (const t of st.trades) {
    if (t.slot > slot - 180 && t.isBuy) {
      buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
      buyTotal180 += t.sol;
    }
    if (t.slot > slot - 60) {
      if (t.isBuy) buy60 += t.sol;
      else sell60 += t.sol;
    }
  }
  let top = 0;
  for (const v of buyerSol.values()) if (v > top) top = v;
  return {
    buyers180: buyerSol.size,
    topShare: buyTotal180 > 0 ? top / buyTotal180 : 1,
    buy60,
    sell60,
  };
}

function pruneTrades(st: MintState, slot: number): void {
  const cutoff = slot - 200;
  let drop = 0;
  while (drop < st.trades.length && st.trades[drop].slot <= cutoff) drop++;
  if (drop > 0) st.trades.splice(0, drop);
}

function applyEvent(ev: any, batchSlot: number): void {
  const slot = typeof ev.slot === "number" ? ev.slot : batchSlot;
  if (ev.event === "CreateEvent") {
    const st = stateFor(String(ev.mint), slot);
    st.createdSlot = slot;
    recordPrice(st, slot, priceFromReserves(toBig(ev.virtual_sol_reserves), toBig(ev.virtual_token_reserves)));
  } else if (ev.event === "TradeEvent") {
    const st = stateFor(String(ev.mint), slot);
    st.realSol = toBig(ev.real_sol_reserves);
    recordPrice(st, slot, priceFromReserves(toBig(ev.virtual_sol_reserves), toBig(ev.virtual_token_reserves)));
    st.trades.push({ slot, isBuy: ev.is_buy === true, user: String(ev.user), sol: Number(toBig(ev.sol_amount)) });
    pruneTrades(st, slot);
  } else if (ev.event === "CompleteEvent") {
    const st = stateFor(String(ev.mint), slot);
    st.completed = true;
  }
}

function applyMark(mark: any, batchSlot: number): void {
  const slot = typeof mark.slot === "number" ? mark.slot : batchSlot;
  const st = stateFor(String(mark.mint), slot);
  st.realSol = toBig(mark.real_quote_reserves);
  recordPrice(st, slot, priceFromReserves(toBig(mark.virtual_quote_reserves), toBig(mark.virtual_token_reserves)));
}

function applyFill(fill: any): void {
  const clientId = String(fill.client_id ?? "");
  const mint = String(fill.mint ?? "");
  const st = mints.get(mint);
  if (fill.side === "buy") {
    const pending = pendingBuys.get(clientId);
    pendingBuys.delete(clientId);
    pendingBuyMints.delete(mint);
    if (fill.status === "filled" && pending) {
      const quote = toBig(fill.quote_lamports);
      const tokens = toBig(fill.token_amount);
      const entryPrice = tokens > 0n ? Number(quote) / Number(tokens) : pending.price;
      positions.set(mint, {
        entryPrice: entryPrice > 0 ? entryPrice : pending.price,
        entrySlot: typeof fill.slot === "number" ? fill.slot : 0,
        kind: pending.kind,
      });
    }
  } else if (fill.side === "sell") {
    pendingSellMints.delete(mint);
    if (fill.status === "filled") {
      positions.delete(mint);
      roundTrips++;
      if (st) {
        st.roundTripped = true;
        st.lastExitSlot = typeof fill.slot === "number" ? fill.slot : st.lastExitSlot;
      }
    }
  }
}

function drawdownScale(equity: number): number {
  if (equity > peakEquity) peakEquity = equity;
  if (!(peakEquity > 0)) return 1;
  const dd = 1 - equity / peakEquity;
  if (dd >= 0.3) return 0.25;
  if (dd >= 0.2) return 0.5;
  if (dd >= 0.1) return 0.75;
  return 1;
}

function orderSize(base: bigint, realSol: bigint, cash: bigint, scale: number): bigint {
  let size = BigInt(Math.floor(Number(base) * scale));
  const reserveCap = (realSol * 8n) / 1000n;
  if (size > reserveCap) size = reserveCap;
  const cashCap = cash / 4n;
  if (size > cashCap) size = cashCap;
  if (size > cash) size = cash;
  return size;
}

function shouldExit(kind: "primary" | "filler", ratio: number, held: number, st: MintState, stats: { buy60: number; sell60: number }): boolean {
  if (kind === "filler") {
    return ratio >= 1.25 || ratio <= 0.9 || held >= 700;
  }
  if (ratio >= 1.5) return true;
  if (ratio <= 0.9) return true;
  if (held >= 1200) return true;
  if (held >= 600 && ratio < 1.02) return true;
  if (held >= 30 && ratio < 1.0 && stats.sell60 > stats.buy60 * 1.2) return true;
  if (held >= 60 && stats.sell60 > stats.buy60 * 2 && st.peak > 0 && st.price < st.peak * 0.94) return true;
  return false;
}

function handleBatch(msg: any): void {
  const seq = typeof msg.seq === "number" ? msg.seq : 0;
  const slot = typeof msg.slot === "number" ? msg.slot : 0;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;

  const events: any[] = Array.isArray(msg.events) ? msg.events : [];
  for (const ev of events) applyEvent(ev, slot);
  const marks: any[] = Array.isArray(msg.marks) ? msg.marks : [];
  for (const mark of marks) applyMark(mark, slot);
  const fills: any[] = Array.isArray(msg.fills) ? msg.fills : [];
  for (const fill of fills) applyFill(fill);

  const account = msg.account ?? {};
  const cash = toBig(account.cash_lamports);
  const accountPositions: any[] = Array.isArray(account.positions) ? account.positions : [];
  const heldTokens = new Map<string, bigint>();
  let equity = Number(cash);
  for (const p of accountPositions) {
    const mint = String(p.mint);
    const tokens = toBig(p.token_amount);
    if (tokens > 0n) {
      heldTokens.set(mint, tokens);
      const st = mints.get(mint);
      if (st && st.price > 0) equity += Number(tokens) * st.price;
      if (!positions.has(mint)) {
        const cost = toBig(p.cost_lamports);
        positions.set(mint, {
          entryPrice: tokens > 0n && cost > 0n ? Number(cost) / Number(tokens) : (st?.price ?? 0),
          entrySlot: slot,
          kind: "primary",
        });
      }
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!heldTokens.has(mint) && !pendingSellMints.has(mint)) positions.delete(mint);
  }
  const scale = drawdownScale(equity);

  const orders: any[] = [];

  const exitMints = [...heldTokens.keys()].sort();
  for (const mint of exitMints) {
    if (orders.length >= MAX_ORDERS) break;
    if (pendingSellMints.has(mint)) continue;
    const st = mints.get(mint);
    const pos = positions.get(mint);
    if (!st || !pos || st.completed) continue;
    if (!(st.price > 0) || !(pos.entryPrice > 0)) continue;
    const ratio = st.price / pos.entryPrice;
    const held = slot - pos.entrySlot;
    const stats = windowStats(st, slot);
    if (shouldExit(pos.kind, ratio, held, st, stats)) {
      orderCounter++;
      orders.push({
        side: "sell",
        client_id: `s${seq}-${orderCounter}`,
        mint,
        token_amount: (heldTokens.get(mint) ?? 0n).toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingSellMints.add(mint);
    }
  }

  const openCount = heldTokens.size + pendingBuyMints.size;
  if (openCount < MAX_POSITIONS && orders.length < MAX_ORDERS) {
    const paceTarget = Math.min(26, elapsed / 1500);
    const fillerNeeded = elapsed > 3000 && roundTrips < paceTarget;
    type Candidate = { mint: string; kind: "primary" | "filler"; mom: number; realSol: bigint; price: number };
    const candidates: Candidate[] = [];
    for (const [mint, st] of mints) {
      if (st.completed || st.roundTripped) continue;
      if (heldTokens.has(mint) || pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;
      const age = slot - st.createdSlot;
      if (age < 30 || age > 6000) continue;
      if (slot - st.lastExitSlot < 900) continue;
      if (!(st.price > 0)) continue;
      const mom = momentum300(st, slot);
      const stats = windowStats(st, slot);
      const primary =
        st.realSol >= 25000000000n &&
        mom >= 1.45 &&
        st.peak > 0 &&
        st.price >= st.peak * 0.9 &&
        stats.buyers180 >= 10 &&
        stats.topShare <= 0.5 &&
        stats.sell60 <= stats.buy60 * 1.5;
      if (primary) {
        candidates.push({ mint, kind: "primary", mom, realSol: st.realSol, price: st.price });
        continue;
      }
      if (fillerNeeded && st.realSol >= 8000000000n && mom >= 1.15 && stats.buyers180 >= 5) {
        candidates.push({ mint, kind: "filler", mom, realSol: st.realSol, price: st.price });
      }
    }
    candidates.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "primary" ? -1 : 1;
      if (b.mom !== a.mom) return b.mom - a.mom;
      if (b.realSol !== a.realSol) return b.realSol > a.realSol ? 1 : -1;
      return a.mint < b.mint ? -1 : 1;
    });
    let slotsLeft = MAX_POSITIONS - openCount;
    let cashLeft = cash;
    for (const cand of candidates) {
      if (slotsLeft <= 0 || orders.length >= MAX_ORDERS) break;
      const base = cand.kind === "primary" ? PRIMARY_BASE : FILLER_BASE;
      const size = orderSize(base, cand.realSol, cashLeft, scale);
      if (size < MIN_BUY) continue;
      orderCounter++;
      const clientId = `b${seq}-${orderCounter}`;
      orders.push({
        side: "buy",
        client_id: clientId,
        mint: cand.mint,
        quote_lamports: size.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingBuys.set(clientId, { mint: cand.mint, kind: cand.kind, price: cand.price });
      pendingBuyMints.add(cand.mint);
      cashLeft -= size;
      slotsLeft--;
    }
  }

  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "batch") {
    handleBatch(msg);
  } else if (msg.type === "done") {
    rl.close();
  }
});
