// Paper bot for the pump.fun replay. Primary trades buy strong 300-slot
// momentum on coins with deep real reserves that still trade near their
// peak, then exit on a 50% gain, a 13% loss, a trailing give-back, or
// staleness. Small filler trades keep the round-trip guardrail paced.
// Protocol: newline-delimited JSON on stdin (hello, batch, done); one reply
// line per batch echoing its seq, carrying orders for that slot.

type Trade = {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
};

type MintState = {
  mint: string;
  createdSlot: number;
  lastSlot: number;
  price: number;
  peakAll: number;
  realSol: number;
  samples: { slot: number; price: number }[];
  trades: Trade[];
  completed: boolean;
  lastExitSlot: number;
  boughtQualifying: boolean;
  roundTripped: boolean;
};

type Position = {
  mint: string;
  tokens: bigint;
  cost: number;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  filler: boolean;
};

const SLOT_MS = 400;
const MIN_ROUND_TRIP = 10000000; // 0.01 SOL in lamports
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pending = new Map<string, { mint: string; side: string; slot: number; filler: boolean }>();
let cash = 0;
let startCash = 0;
let peakEquity = 0;
let orderSeq = 0;
let roundTrips = 0;
let firstSlot = -1;
let nowSlot = 0;
let sizeScale = 1;

function getMint(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint,
      createdSlot: slot,
      lastSlot: slot,
      price: 0,
      peakAll: 0,
      realSol: 0,
      samples: [],
      trades: [],
      completed: false,
      lastExitSlot: -100000,
      boughtQualifying: false,
      roundTripped: false,
    };
    mints.set(mint, s);
  }
  return s;
}

function priceFromReserves(vq: string, vt: string): number {
  const t = Number(vt);
  if (!(t > 0)) return 0;
  return Number(vq) / t;
}

function notePrice(s: MintState, slot: number, price: number): void {
  if (!(price > 0)) return;
  s.price = price;
  if (price > s.peakAll) s.peakAll = price;
  s.lastSlot = slot;
  const last = s.samples[s.samples.length - 1];
  if (last && last.slot === slot) {
    last.price = price;
  } else {
    s.samples.push({ slot, price });
  }
  while (s.samples.length > 0 && s.samples[0].slot < slot - 1500) s.samples.shift();
  const p = positions.get(s.mint);
  if (p && price > p.peakPrice) p.peakPrice = price;
}

function priceAgo(s: MintState, slot: number, back: number): number {
  const target = slot - back;
  let best = 0;
  for (const sm of s.samples) {
    if (sm.slot <= target) best = sm.price;
    else break;
  }
  return best;
}

function flow(s: MintState, slot: number, window: number): { buySol: number; sellSol: number; buyers: number; topShare: number } {
  let buySol = 0;
  let sellSol = 0;
  const perBuyer = new Map<string, number>();
  for (let i = s.trades.length - 1; i >= 0; i--) {
    const t = s.trades[i];
    if (t.slot < slot - window) break;
    if (t.buy) {
      buySol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) || 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return { buySol, sellSol, buyers: perBuyer.size, topShare: buySol > 0 ? top / buySol : 1 };
}

function maxPriceAgo(s: MintState, slot: number, back: number): number {
  let best = 0;
  for (const sm of s.samples) {
    if (sm.slot >= slot - back && sm.price > best) best = sm.price;
  }
  return best;
}

function equity(): number {
  let eq = cash;
  for (const p of positions.values()) {
    const s = mints.get(p.mint);
    if (s && s.price > 0) eq += Number(p.tokens) * s.price;
  }
  return eq;
}

function updateDrawdownGuard(): void {
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  if (peakEquity <= 0) return;
  const dd = 1 - eq / peakEquity;
  if (dd > 0.32) sizeScale = 0;
  else if (dd > 0.18) sizeScale = 0.5;
  else sizeScale = 1;
}

function hasPending(mint: string): boolean {
  for (const o of pending.values()) if (o.mint === mint) return true;
  return false;
}

function pendingBuys(): number {
  let n = 0;
  for (const o of pending.values()) if (o.side === "buy") n++;
  return n;
}

function buySize(s: MintState, filler: boolean): number {
  const capByReserve = Math.floor(s.realSol * 0.009); // stay under 1% of real reserve
  const base = filler ? 30000000 : 200000000;
  let size = Math.min(capByReserve, Math.floor(base * sizeScale));
  const cashCap = Math.floor(cash * 0.25);
  if (size > cashCap) size = cashCap;
  return size;
}

function primaryScore(s: MintState, slot: number): number {
  if (s.completed || s.price <= 0 || s.roundTripped) return -1;
  const age = slot - s.createdSlot;
  if (age < 30 || age > 6000) return -1;
  if (slot - s.lastExitSlot < 900) return -1;
  if (positions.has(s.mint) || hasPending(s.mint)) return -1;
  if (s.realSol < 25000000000) return -1;
  const p300 = priceAgo(s, slot, 300);
  if (p300 <= 0) return -1;
  const mom300 = s.price / p300;
  if (mom300 < 1.45) return -1;
  if (s.peakAll > 0 && s.price < s.peakAll * 0.8) return -1;
  const f = flow(s, slot, 180);
  if (f.buyers < 10) return -1;
  if (f.topShare > 0.5) return -1;
  const f60 = flow(s, slot, 60);
  if (f60.sellSol > f60.buySol * 1.5) return -1;
  return mom300 + Math.min(f.buySol / 3000000000, 2);
}

function fillerScore(s: MintState, slot: number): number {
  if (s.completed || s.price <= 0 || s.roundTripped) return -1;
  const age = slot - s.createdSlot;
  if (age < 30 || age > 6000) return -1;
  if (slot - s.lastExitSlot < 900) return -1;
  if (positions.has(s.mint) || hasPending(s.mint)) return -1;
  if (s.realSol < 8000000000) return -1;
  const p300 = priceAgo(s, slot, 300);
  if (p300 <= 0) return -1;
  const mom300 = s.price / p300;
  if (mom300 < 1.15) return -1;
  const f = flow(s, slot, 180);
  if (f.buyers < 5) return -1;
  return mom300;
}

function shouldExit(p: Position, slot: number): boolean {
  const s = mints.get(p.mint);
  if (!s || s.price <= 0 || p.entryPrice <= 0) return false;
  if (s.completed) return false;
  const held = slot - p.entrySlot;
  const ratio = s.price / p.entryPrice;
  if (p.filler) {
    if (ratio >= 1.25) return true;
    if (ratio <= 0.9) return true;
    if (held >= 700) return true;
    return false;
  }
  if (ratio >= 1.42) return true;
  if (ratio <= 0.88) return true;
  if (p.peakPrice >= p.entryPrice * 1.2 && s.price <= p.peakPrice * 0.85) return true;
  if (held >= 1100) return true;
  if (held >= 600 && ratio < 1.02) return true;
  const f = flow(s, slot, 60);
  if (held >= 60 && f.sellSol > f.buySol * 2 && s.price < p.peakPrice * 0.94) return true;
  return false;
}

function handleBatch(batch: any): any[] {
  const slot: number = batch.slot;
  nowSlot = slot;
  if (firstSlot < 0) firstSlot = slot;

  for (const ev of batch.events || []) {
    if (ev.event === "CreateEvent") {
      const s = getMint(ev.mint, ev.slot);
      s.createdSlot = ev.slot;
      notePrice(s, ev.slot, priceFromReserves(ev.virtual_quote_reserves, ev.virtual_token_reserves));
    } else if (ev.event === "TradeEvent") {
      const s = getMint(ev.mint, ev.slot);
      s.realSol = Number(ev.real_quote_reserves || ev.real_sol_reserves || 0);
      notePrice(s, ev.slot, priceFromReserves(ev.virtual_quote_reserves, ev.virtual_token_reserves));
      s.trades.push({ slot: ev.slot, buy: !!ev.is_buy, sol: Number(ev.sol_amount || ev.quote_amount || 0), user: String(ev.user || "") });
      while (s.trades.length > 0 && s.trades[0].slot < slot - 1500) s.trades.shift();
    } else if (ev.event === "CompleteEvent") {
      const s = getMint(ev.mint, ev.slot);
      s.completed = true;
    }
  }
  for (const mk of batch.marks || []) {
    const s = getMint(mk.mint, mk.slot);
    s.realSol = Number(mk.real_quote_reserves || 0);
    notePrice(s, mk.slot, priceFromReserves(mk.virtual_quote_reserves, mk.virtual_token_reserves));
  }

  for (const f of batch.fills || []) {
    const pend = pending.get(f.client_id);
    pending.delete(f.client_id);
    const s = mints.get(f.mint);
    if (f.status !== "filled") continue;
    if (f.side === "buy") {
      const quote = Number(f.quote_lamports);
      const tokens = BigInt(f.token_amount);
      if (s && quote >= MIN_ROUND_TRIP) s.boughtQualifying = true;
      if (tokens > 0n) {
        const px = quote / Number(tokens);
        const ex = positions.get(f.mint);
        if (ex) {
          ex.tokens += tokens;
          ex.cost += quote;
          ex.entryPrice = ex.cost / Number(ex.tokens);
        } else {
          positions.set(f.mint, { mint: f.mint, tokens, cost: quote, entrySlot: f.slot, entryPrice: px, peakPrice: px, filler: pend ? pend.filler : false });
        }
      }
    } else if (f.side === "sell") {
      if (s) {
        s.lastExitSlot = f.slot;
        if (s.boughtQualifying && !s.roundTripped) {
          s.roundTripped = true;
          roundTrips++;
        }
      }
      const ex = positions.get(f.mint);
      if (ex) {
        ex.tokens -= BigInt(f.token_amount);
        if (ex.tokens <= 0n) positions.delete(f.mint);
      }
    }
  }

  const acct = batch.account || { cash_lamports: "0", positions: [] };
  cash = Number(acct.cash_lamports);
  const acctMints = new Set<string>();
  for (const ap of acct.positions || []) {
    acctMints.add(ap.mint);
    const tokens = BigInt(ap.token_amount);
    const cost = Number(ap.cost_lamports);
    const ex = positions.get(ap.mint);
    if (!ex && tokens > 0n) {
      const px = cost / Number(tokens);
      positions.set(ap.mint, { mint: ap.mint, tokens, cost, entrySlot: slot, entryPrice: px, peakPrice: px, filler: false });
    } else if (ex) {
      ex.tokens = tokens;
      ex.cost = cost;
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!acctMints.has(mint) && !hasPending(mint)) positions.delete(mint);
  }

  updateDrawdownGuard();

  const orders: any[] = [];

  for (const p of positions.values()) {
    if (orders.length >= MAX_ORDERS) break;
    if (hasPending(p.mint)) continue;
    if (p.tokens <= 0n) continue;
    if (shouldExit(p, slot)) {
      const cid = `s${orderSeq++}`;
      pending.set(cid, { mint: p.mint, side: "sell", slot, filler: false });
      orders.push({ side: "sell", client_id: cid, mint: p.mint, token_amount: p.tokens.toString(), max_slippage_bps: 700 });
    }
  }

  const elapsed = slot - firstSlot;
  const paceTarget = Math.min(26, Math.floor(elapsed / 1500));
  const needFiller = elapsed > 3000 && roundTrips < paceTarget;
  const openSlots = MAX_POSITIONS - positions.size - pendingBuys();
  if (openSlots > 0 && sizeScale > 0) {
    const scored: { s: MintState; score: number; filler: boolean }[] = [];
    for (const s of mints.values()) {
      if (slot - s.lastSlot > 400) continue;
      const sc = primaryScore(s, slot);
      if (sc >= 0) {
        scored.push({ s, score: sc, filler: false });
      } else if (needFiller) {
        const fs = fillerScore(s, slot);
        if (fs >= 0) scored.push({ s, score: fs - 10, filler: true });
      }
    }
    scored.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
    let placed = 0;
    for (const c of scored) {
      if (placed >= openSlots || orders.length >= MAX_ORDERS) break;
      if (c.filler && placed >= 1) continue;
      const size = buySize(c.s, c.filler);
      if (size < MIN_ROUND_TRIP) continue;
      const cid = `b${orderSeq++}`;
      pending.set(cid, { mint: c.s.mint, side: "buy", slot, filler: c.filler });
      orders.push({ side: "buy", client_id: cid, mint: c.s.mint, quote_lamports: String(size), max_slippage_bps: 500 });
      placed++;
    }
  }

  if (slot % 500 < 2) {
    for (const [mint, s] of mints) {
      if (!positions.has(mint) && slot - s.lastSlot > 4000) mints.delete(mint);
    }
  }

  return orders;
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      cash = Number(msg.capital?.lamports || 0);
      startCash = cash;
      peakEquity = cash;
    } else if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
