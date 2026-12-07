# Strategy — selective trend rider

## The game

The bot starts with 1 BTC of paper money and answers one decision per
15-minute candle line for ETH, SOL and RAY, each quoted in BTC. A buy or
sell is 20–100% of total holdings, fills at the next candle's open, and
pays a 0.3% fee. The score is **final BTC × (1 − worst drawdown)**.
Nothing trades for real.

Two facts drive everything:

1. **The drawdown is multiplicative.** Losing 5% of equity to drawdown
   costs exactly as much score as losing 5% of final BTC — and a
   drawdown, unlike a bad trade, can never be won back by later gains
   (the worst point of the equity curve stays in the score). Protecting
   capital matters at least as much as finding upside.
2. **The fee punishes churn.** Every round trip costs ~0.6% of the
   amount traded. At 15-minute candles, a strategy that trades on every
   wiggle pays the fee dozens of times and bleeds out — the house's
   naive momentum baseline scores 0.62 BTC on the practice window for
   exactly this reason (440 trades, 0.23 BTC of fees).

## What the bot does

**Mostly it holds BTC.** It enters an asset only on a strong, confirmed
move and exits fast when the move fails.

- **Entry — 20% of total holdings** (the minimum size), one position per
  asset, when the close is more than **+3% above the close 8 candles
  ago** (a 2-hour move). The 2-hour window, not 1 hour, is what filters
  out whipsaws: at ~0.3–0.45% volatility per 15-minute step, a +3% move
  over 2 hours is a real move, not noise. Backtests on the practice
  window and on synthetic up/flat/down windows showed the 2-hour
  window beats the 1-hour one on the worst case across regimes.
- **Exit — the whole position**, on whichever comes first:
  - a **2% trailing stop** below the highest close since entry, or
  - the 2-hour move turning below **−3%** (momentum reversal).
- **Circuit breaker — stop entering.** The bot replays the house
  engine's exact integer ledger, so it always knows its own equity. If
  equity falls **3% below its peak**, it stops entering for the rest of
  the run (open positions still exit on their stops). This caps the
  worst drawdown at roughly 3% plus whatever a stop lets through.
- **The minimum-trade bar.** An entry needs at least one filled trade
  or it takes no prize, whatever its score. While no buy has been
  decided, the entry threshold falls in tiers: **+1.5%** after step 240,
  **any positive 2-hour move** after step 264, and at the last step
  entries are allowed (276) the first line buys whatever it says. A
  buy made only to meet the bar can lose at most the 2% trailing stop
  on 20% of holdings (about 0.4% of the portfolio) plus its fees — a
  small price for prize eligibility.
- **No entries in the last 12 steps.** A position opened that late
  cannot outrun its fill + liquidation fees.

## What it deliberately does not do

- **No mean reversion.** Buying dips ("catching falling knives") lost
  badly in backtests: in a down market it buys into the fall and the
  drawdown penalty compounds the loss.
- **No pyramiding.** Adding to winners raised the worst-case drawdown
  more than it raised the final BTC.
- **No big sizes.** 25–30% positions scored slightly better on the
  practice window but clearly worse in down/flat synthetic windows.
  20% keeps a 10% adverse move in any one asset to ~2% of the
  portfolio.
- **No floats, no clock, no randomness.** Every decision is exact
  integer (BigInt) arithmetic on the pBTC price strings, so two runs
  give byte-identical answers, as the grader requires.

## How it tracks its own ledger

The bot mirrors the house engine's rules exactly, in pBTC:

- Total holdings E = BTC balance + every position at its latest close.
- A buy's spend is floor(E × 20 / 100); it is refused (treated as a
  hold, no state change) when the spend exceeds the balance less the
  BTC already committed to buys waiting to fill.
- An order is only treated as held once its fill is confirmed on the
  asset's next candle (t + 15 minutes, filled at that candle's open);
  a missing candle means the order was rejected and nothing changed.
- A sell's quantity is fixed at decision time from E and the latest
  close, capped at the position; it fills at the next open with the
  same 0.3% fee.

## Results on the kit's practice window (1–4 Dec 2026, 288 steps)

- **Score 1.0077 BTC** (final 1.0173 BTC, worst drawdown 0.94%),
  4 trades, 0 rejected decisions, verified with the kit's
  `grade-local` (L1 regrade reproduced byte for byte).
- Baselines for comparison: hold scores 1.0000 but makes no trade and
  takes no prize; the house momentum baseline scores 0.6209.
- Robustness, same bot, no retuning: mirrored (down-market) practice
  window 0.9907; synthetic random-walk windows with −5%/0%/+5% drift
  over 72 hours score 0.994 / 0.994 / 0.994 on average (worst seed
  0.984). The bot is built to survive a bad window, not to bet on a
  good one.
