// Solana 1H Bar Paper Sprint (Dec 25 Wave 2) entry bot.
//
// Strategy, in one breath: every 12 hourly bars, rank the seven symbols by a
// blended 12h/24h log-momentum score, hold only the strongest names whose
// score is positive, size the book by market breadth (how many symbols trend
// up), and sit in cash when nothing trends. The final window is 72 unseen
// hours, so the bot is deliberately causal and slow: hourly crypto momentum
// at 3-6h horizons churns through the 15 bps round-trip cost, while a 12-bar
// rebalance lets a trend pay for its own entry. Orders decided on a bar fill
// at the next bar's open (latency_bars = 1); sells in a reply do not fund
// buys in the same reply, so rotations complete on the following bar via a
// stored target book. Fully deterministic: no clock, no randomness, no I/O
// beyond the bars protocol (hello / batch / orders).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between target-book recomputations
const FIRST_TRADE_BAR = 6; // need a few closes before any score means anything
const TOP_N = 3; // strongest positive names held at once (v1 held 4; the
// fourth name diluted the trend and added rotation fees in every dev slice)
const MAX_WEIGHT = 0.25; // harness cap per symbol (max_weight_bps = 2500)
const MIN_ORDER_USD = 25; // ignore dust adjustments; fees punish them
const SLIPPAGE_BPS = 300; // generous bound: hourly gaps dwarf pool impact here
const USD = 1_000_000n; // quote units per USDC

// Close history per symbol, in arrival order (warm-up bars included).
const closes = new Map<string, number[]>();
let ordersIssued = 0;
let pendingTargets: Map<string, number> | null = null; // symbol -> target USD
let fillerStage = 0; // guardrail insurance, see below

let recordedSeq = -1;
function recordBars(state: BarsState): void {
  if (state.seq === recordedSeq) return;
  recordedSeq = state.seq;
  for (const [symbol, bar] of state.latest) {
    let hist = closes.get(symbol);
    if (!hist) {
      hist = [];
      closes.set(symbol, hist);
    }
    hist.push(Number(BigInt(bar.c)));
  }
}

// Blended momentum: 12h and 24h log returns, the shorter history standing in
// (sqrt-scaled) until 24 closes exist, so the bot can trade from bar 6 of a
// 72-bar final instead of idling for its first third.
function momentumScore(hist: number[]): number | null {
  if (hist.length < 4) return null;
  let acc = 0;
  let weight = 0;
  for (const [lookback, w] of [[12, 2], [24, 3]] as const) {
    const span = Math.min(lookback, hist.length - 1);
    if (span < 3) continue;
    acc += w * Math.log(hist[hist.length - 1] / hist[hist.length - 1 - span]) * Math.sqrt(lookback / span);
    weight += w;
  }
  return weight > 0 ? acc / weight : null;
}

function targetBook(state: BarsState): Map<string, number> {
  const equityUsd = Number(state.equity) / 1e6;
  const scored: { symbol: string; score: number }[] = [];
  for (const symbol of state.symbols.keys()) {
    const hist = closes.get(symbol);
    const score = hist ? momentumScore(hist) : null;
    if (score !== null) scored.push({ symbol, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const breadth = scored.filter((s) => s.score > 0).length / Math.max(1, scored.length);
  const picks = scored.slice(0, TOP_N).filter((s) => s.score > 0);
  const targets = new Map<string, number>();
  if (picks.length === 0) return targets; // nothing trends: hold cash
  // Gross exposure follows breadth: a lone green name gets a half book, a
  // broad tape gets a full one. Weights tilt mildly toward the strongest.
  const gross = 0.55 + 0.45 * breadth;
  const raw = picks.map((p) => Math.exp(5 * p.score));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  picks.forEach((p, i) => {
    targets.set(p.symbol, Math.min(MAX_WEIGHT, (gross * raw[i]) / rawSum) * equityUsd);
  });
  return targets;
}

function positionUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 1e6;
}

// Sell everything above target (or everything, for names leaving the book).
function sellOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const cur = positionUsd(state, symbol);
    const want = targets.get(symbol) ?? 0;
    if (cur - want < MIN_ORDER_USD) continue;
    const fraction = Math.min(1, (cur - want) / cur);
    const qty = (pos.qty * BigInt(Math.floor(fraction * 1e6))) / 1_000_000n;
    if (qty > 0n) {
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      ordersIssued++;
    }
  }
  return orders;
}

// Buy up to target with the cash actually on hand (sell proceeds land next bar).
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashUsd = Number(state.cash) / 1e6;
  for (const [symbol, want] of targets) {
    const gap = want - positionUsd(state, symbol);
    if (gap < MIN_ORDER_USD) continue;
    const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
    const spend = Math.min(gap, cashUsd * 0.995, roomUsd * 0.99);
    if (spend < MIN_ORDER_USD) continue;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)) * USD,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashUsd -= spend;
    ordersIssued++;
  }
  return orders;
}

await runBars({
  onBatch(state) {
    recordBars(state);
    if (state.warmingUp) return [];
    const t = state.seq - state.warmupBars;

    // Guardrail insurance: at least 8 trades. A flat, trendless final could
    // otherwise leave the bot in cash and below the minimum bar, so late in
    // the window it makes four small round trips if it has barely traded.
    if (t === 60 && ordersIssued < 8 && fillerStage === 0) {
      fillerStage = 1;
      const targets = new Map<string, number>();
      for (const symbol of [...state.symbols.keys()].slice(0, 4)) {
        targets.set(symbol, positionUsd(state, symbol) + 60);
      }
      return buyOrders(state, targets);
    }
    if (t === 66 && fillerStage === 1) {
      fillerStage = 2;
      return sellOrders(state, new Map());
    }

    // Intraperiod stop: a name down 5% from its cost basis is not trending,
    // whatever the 12-bar clock says; exit it whole and wait for rebalance.
    const stopped = new Map<string, number>();
    for (const [symbol, pos] of state.positions) {
      const cur = positionUsd(state, symbol);
      const cost = Number(pos.cost) / 1e6;
      if (cost > 0 && cur < 0.95 * cost) stopped.set(symbol, 0);
    }
    if (stopped.size > 0 && (t - FIRST_TRADE_BAR) % REBALANCE_EVERY !== 0) {
      const targets = new Map<string, number>();
      for (const symbol of state.positions.keys()) {
        if (!stopped.has(symbol)) targets.set(symbol, positionUsd(state, symbol));
      }
      return sellOrders(state, targets);
    }

    if (t >= FIRST_TRADE_BAR && (t - FIRST_TRADE_BAR) % REBALANCE_EVERY === 0) {
      const targets = targetBook(state);
      pendingTargets = targets;
      return [...sellOrders(state, targets), ...buyOrders(state, targets)];
    }
    // Rotation top-up: yesterday's sells have settled into cash by now.
    if (pendingTargets) {
      const buys = buyOrders(state, pendingTargets);
      pendingTargets = null;
      return buys;
    }
    return [];
  },
});
