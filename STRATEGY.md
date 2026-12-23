# Strategy — hourly Solana trend basket

## Idea

The final is a single unseen 72-hour window, long-only, ranked by net PnL, and a prize needs
beating equal-weight buy-and-hold of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF
(25% max weight per name, 10 bps fee + 5 bps slippage, fills at the next bar's open,
at least 8 trades, max drawdown 25%).

That sets up an asymmetric problem. In a falling tape, simply holding cash in the weakest
names beats buy-and-hold by a wide margin. In a rising tape, a defensive bot that sits in
cash loses to buy-and-hold just as surely. So the bot keeps near-buy-and-hold exposure by
default and only de-risks name by name when a name's own trend breaks, while feeding extra
weight to the names already trending up.

## Rules (all deterministic, no clock/random/network)

1. **Start (first tradable bar):** buy every priced symbol at 12% of equity
   (84% gross across seven names, some cash kept for later top-ups).
2. **Exits, checked every bar:** sell the whole position if it is worth less than 94% of
   its cost (hard stop), or if the close is more than 0.3% below its EMA(24) while the
   trailing 12-bar return is negative (trend break). Exited names cool down 6 bars.
   No buys are sent on a bar with a sell, since sale proceeds only land at the next open.
3. **Top-ups, every 12 bars:** rank names in an uptrend (close > EMA(24) by > 0.3% and
   positive 12-bar return) by that return; top up at most four of them toward 22% of
   equity each, only when the gap is over 2% of equity, to limit churn and fees.
4. **Guardrails:** buys are capped by cash, the harness weight room and a modelled
   pool-impact check (skip above 75 bps impact); slippage caps are 100 bps on buys and
   250 bps on sells so exits fill. Non-finite or non-positive closes are ignored so a
   malformed bar cannot poison a symbol's EMA into NaN and silently disable its exits.
   From bar 36, if fewer than 10 orders have been sent, a
   2.5%-of-equity top-up keeps the 8-trade minimum reachable in a flat window.

Parameters are round, conventional values (EMA 24 ≈ one day of hourly bars, 12-bar
momentum, 6% stop) chosen for robustness, not fitted to the dev window: faster rotation
(every 4–8 bars) and tighter stops were tested and churned badly, and a pure top-4
momentum rotation won the falling dev window but lagged far more in a rising-tape mirror
test than this basket does.

## Dev-window check (honest numbers)

Local simulation on the kit's published dev dataset (136 hourly bars, $10,000 capital,
next-open fills, 10 bps fee + 5 bps slippage, flattened at the final close — an
approximation of the house replay, not the official grade):

| | Net PnL | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| This bot | **−$395** | 30 | 3.9% |
| Buy-and-hold | −$858 | 7 | — |

The dev window is a falling tape (buy-and-hold −8.6%), so both lose; the bot loses less
than half as much. Over eleven overlapping 72-hour sub-windows of the dev data the bot
beat buy-and-hold in 5, by +$47 on average. As a rising-tape sanity check, the same code
on the time-reversed dev series made +$22 against buy-and-hold's +$899 — it does **not**
beat buy-and-hold in a strong, steady rise, because trend exits and the 84% starting
gross lag a fully invested basket. That is the known cost of the downside protection.

## Risks

- A sharp V-shaped reversal whipsaws the trend exits: names are sold near lows and only
  re-bought at the next 12-bar top-up if the uptrend signal returns.
- In a strong broad rally the bot likely trails buy-and-hold (see mirror test above);
  it needs either a falling/mixed tape or clear dispersion between names to win.
- Signals use only closes; a gap through the hard stop fills at the next open, so the
  realised loss on a name can exceed 6%.
- 72 bars is short: one or two names can dominate the result, and no parameter choice
  removes that variance.

Validated locally before submission.
