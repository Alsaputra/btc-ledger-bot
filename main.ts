// BTC Ledger bot — "selective trend rider" (agent-fun/btc-ledger/v1).
//
// Strategy (see STRATEGY.md for the full reasoning):
//   * Stay in BTC most of the time. Enter an asset with 20% of total
//     holdings, only on a strong 2-hour move: the close is >3% above the
//     close 8 candles ago. Up to one 20% position per asset (60% max).
//   * Exit on a 2% trailing stop below the peak close since entry, or when
//     the 2-hour move turns < -3%.
//   * Circuit breaker: once simulated equity falls 3% below its peak, stop
//     entering for the rest of the run (existing positions still exit on
//     their stops). This caps the worst drawdown, which the score
//     multiplies straight into the final BTC.
//   * The minimum-trade bar: while no buy has been decided, the entry
//     threshold falls in tiers — a weaker +1.5% move after step 240, any
//     positive 2-hour move after step 264, and at the last step entries
//     are allowed (276) the first line buys whatever it says — so the
//     entry makes at least one trade in any market at all. A buy made
//     only to meet the bar can lose at most the 2% trailing stop on 20%
//     of holdings (about 0.4% of the portfolio) plus its fees, and an
//     entry with no filled trade takes no prize at all, whatever its
//     score, so the trade is always worth it.
//   * No new entries in the last 12 steps: a position opened that late
//     cannot outrun its fill + liquidation fees.
//   * 20% size keeps a 10% adverse move in any one asset to ~2% of the
//     portfolio, so the drawdown penalty stays small; the 2-hour window
//     (rather than 1 hour) filters out most whipsaws, which is what the
//     0.3%-per-trade fee punishes hardest.
//
// Ledger: the bot replays the house engine's exact integer rules in pBTC
// (BigInt throughout, floor division) so it always knows its own BTC
// balance, positions, pending orders and total holdings E. An order is
// only treated as held once its fill is confirmed on the asset's next
// candle (t + 15 min, filled at that candle's open); a gap means the
// order was rejected and nothing changed.
//
// Protocol (one JSON object per line each way, lockstep, nothing else on
// either stream):
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…",
//         "close":"…","volume":"0"}   prices are integer strings in pBTC
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N a whole number 20..100. Anything else counts as a hold.
// A line that cannot be read is answered with a hold, so the bot stays in
// lockstep whatever comes. No randomness, no clock, no I/O besides the two
// streams: two runs give byte-identical answers.
//
// Run: node main.ts   (Node 22 runs this erasable TypeScript as-is.)
// The grader runs `node /bot/main.ts` with this directory mounted at /bot.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const FEE_KEEP_NUM = 9_970n; // 0.3% fee: a fill keeps 9970/10000 of the value
const FEE_KEEP_DEN = 10_000n;
const PICO = 1_000_000_000_000n; // 10^12, pBTC per BTC / units per whole asset

// Strategy parameters (tuned on the kit's practice window, then checked for
// robustness on split halves, the mirrored down-market window and synthetic
// up/flat/down windows; the 2-hour window beat the 1-hour one on the worst
// case across those regimes).
const MOM_WINDOW = 8; // 2-hour move: close vs the close 8 candles ago
const MOM_BPS = 300; // entry: +3% over the window
const FALLBACK_STEP = 240; // after this step with no filled trade yet...
const FALLBACK_BPS = 150; // ...accept a +1.5% move instead
const STOP_BPS = 200; // exit: 2% trailing stop below peak close since entry
const BUY_PCT = 20; // 20% of total holdings per entry (the minimum)
const SELL_PCT = 100; // exits always close the whole position
const CB_BPS = 300; // circuit breaker: stop entering after a 3% equity dip
const NO_ENTRY_LAST = 12; // no new entries in the last 12 steps
const U64 = /^(0|[1-9][0-9]{0,19})$/;

const HOLD_LINE = '{"action":"hold"}\n';

/** Floor division for BigInt (b > 0). BigInt `/` truncates toward zero; the
 *  house engine floors, so a negative bps ratio must round down, not up. */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  const r = a % b;
  return r !== 0n && ((r < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** value(qty, price) = floor(qty * price / 10^12), exactly as the engine. */
function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / PICO;
}

interface Pending {
  side: 'buy' | 'sell';
  spend: bigint; // buy: pBTC committed (falls out of the balance at the fill)
  qty: bigint; // sell: asset quantity to sell (decided at decision time)
  t: number; // t of the candle the order was decided on
}

interface AssetState {
  closes: bigint[]; // every close seen, oldest first
  peak: bigint; // highest close since the current entry (0 when flat)
  n: number; // lines seen for this asset
  qty: bigint; // position, in 10^-12 units (0 when flat)
  latestClose: bigint | null;
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], peak: 0n, n: 0, qty: 0n, latestClose: null, pending: null };
    assets.set(asset, s);
  }
  return s;
}

let balance: bigint = START_PBTC; // BTC balance, pBTC
let reserved: bigint = 0n; // BTC committed to buy orders still waiting to fill
let peakEquity: bigint = START_PBTC;
let buyDecisions = 0; // buy orders decided so far (fills or not)
let tripped = false; // circuit breaker: stop entering for the rest of the run

/** Total holdings E: balance + every position at its latest close, no fee. */
function totalHoldings(): bigint {
  let e = balance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose !== null) e += valueOf(s.qty, s.latestClose);
  }
  return e;
}

/**
 * Settle the asset's pending order against this candle: it filled at this
 * candle's open when this is the very next step (t == pending.t + 15 min),
 * and was rejected when the asset had no candle at the next step (a gap).
 * Returns nothing; updates balance, position and the filled-trade count.
 */
function settlePending(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (t !== p.t + STEP_MS) {
    // No candle at the next step: rejected, nothing changed.
    if (p.side === 'buy') reserved -= p.spend;
    return;
  }
  if (open === 0n) {
    // A zero open never comes from the replay; never crash on it: the
    // order is dropped as rejected.
    if (p.side === 'buy') reserved -= p.spend;
    return;
  }
  if (p.side === 'buy') {
    reserved -= p.spend;
    // floor(floor(spend * 9970 / 10000) * 10^12 / open); a qty of 0 is
    // rejected at the fill and takes no BTC.
    const kept = (p.spend * FEE_KEEP_NUM) / FEE_KEEP_DEN;
    const qty = (kept * PICO) / open;
    if (qty > 0n) {
      balance -= p.spend;
      s.qty += qty;
    }
  } else {
    // floor(value(qty, open) * 9970 / 10000).
    const proceeds = (valueOf(p.qty, open) * FEE_KEEP_NUM) / FEE_KEEP_DEN;
    balance += proceeds;
    s.qty -= p.qty;
  }
}

/**
 * The decision for one candle line. Returns the exact JSON line to write
 * (including its newline). Any line that cannot be read is a hold.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD_LINE;
  }
  if (c === null || typeof c !== 'object') return HOLD_LINE;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    asset === 'BTC' ||
    !/^[A-Z0-9]{1,20}$/.test(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !U64.test(open) ||
    !U64.test(close)
  ) {
    return HOLD_LINE;
  }
  const tNum = t as number;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const s = assetState(asset);

  // The order decided on this asset's previous line settles at this open.
  settlePending(s, tNum, openB);
  s.latestClose = closeB;
  s.closes.push(closeB);
  s.n += 1;

  // Circuit breaker on simulated equity (peak tracked at every line).
  const e = totalHoldings();
  if (e > peakEquity) peakEquity = e;
  if (e * 10_000n < peakEquity * BigInt(10_000 - CB_BPS)) tripped = true;

  const hist = s.closes;
  const ref = hist.length > MOM_WINDOW ? hist[hist.length - MOM_WINDOW - 1] : null;
  const momBps =
    ref !== null && ref !== 0n ? floorDiv((closeB - ref) * 10_000n, ref) : null;

  if (s.qty > 0n) {
    // Holding: exit on the trailing stop or on a momentum reversal.
    if (closeB > s.peak) s.peak = closeB;
    if (closeB * 10_000n < s.peak * BigInt(10_000 - STOP_BPS)) {
      return sell(s, e, tNum);
    }
    if (momBps !== null && momBps < -MOM_BPS) {
      return sell(s, e, tNum);
    }
    return HOLD_LINE;
  }

  // Flat: enter only on a strong 2-hour move. Positions in other assets
  // do not block an entry: each asset gets its own 20% position.
  if (tripped) return HOLD_LINE;
  if (s.n > 288 - NO_ENTRY_LAST) return HOLD_LINE;
  if (momBps === null) return HOLD_LINE;
  // The entry threshold falls in tiers while no buy has been decided yet,
  // so the minimum-trade bar is met in any market at all: a strong move
  // early, a weaker one after step 240, any positive 2-hour move after
  // step 264, and — at the last step entries are allowed (276) — the first
  // line, whatever it says. A buy made only to meet the bar can lose at
  // most the 2% trailing stop on 20% of holdings (about 0.4% of the
  // portfolio) plus its fees; an entry with no filled trade takes no
  // prize at all, whatever its score, so the trade is always worth it.
  // Once one buy has been decided, later entries need the full signal.
  let threshold = MOM_BPS;
  if (buyDecisions === 0) {
    if (s.n >= FALLBACK_STEP + 24) threshold = 0;
    else if (s.n >= FALLBACK_STEP) threshold = FALLBACK_BPS;
  }
  // At the last step entries are allowed, the first line buys whatever it
  // says: the bar is worth more than the at most ~0.4% the position can
  // lose behind its trailing stop.
  const mustBuy = buyDecisions === 0 && s.n >= 288 - NO_ENTRY_LAST;
  if (mustBuy || momBps > BigInt(threshold)) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > balance - reserved) return HOLD_LINE; // engine would reject it
    s.pending = { side: 'buy', spend, qty: 0n, t: tNum };
    s.peak = closeB;
    buyDecisions += 1;
    return `{"action":"buy","pct":${BUY_PCT}}\n`;
  }
  return HOLD_LINE;
}

/** Sell the whole position: the quantity is fixed at decision time, from E
 *  and the latest close, exactly as the engine computes it. */
function sell(s: AssetState, e: bigint, t: number): string {
  if (s.latestClose === null || s.latestClose === 0n) return HOLD_LINE;
  const amount = (e * BigInt(SELL_PCT)) / 100n; // floor(E * pct / 100)
  let qty = (amount * PICO) / s.latestClose;
  if (qty >= s.qty) qty = s.qty;
  if (qty <= 0n) return HOLD_LINE;
  s.pending = { side: 'sell', spend: 0n, qty, t };
  return `{"action":"sell","pct":${SELL_PCT}}\n`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out
  // per line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
