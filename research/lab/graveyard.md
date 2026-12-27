# Graveyard

Ideas that were tested on ETHUSD and did not survive, and why. Read this before testing anything:
an idea listed here is not tested again unless something material is different, and the entry says what.

Costs used unless stated: 11.8 bps round trip at market, 8.26 bps with a resting limit entry.
"Before fees" figures are per trade.

| Idea | Tested | Data | Result | Why it died |
|---|---|---|---|---|
| The scanner fleet as it trades (39 scanners, 1m to 30m) | Dec 2026 | 2,887 live paper trades, 16 days | +$33 before fees, $548 fees, profit factor 0.73 | Entries make about 0.5 bps before fees |
| Full-year replay of the fleet | Dec 2026 | All of 2026 | −$146k as replayed; −$22k with fees set to zero | Loses even without fees |
| Time stop (close after N minutes) | Dec 2026 | Year replay and 14 days live | About zero without the fee waiver; +$20.7k on the replay with it, −$57 live | Replay gain did not appear on live trades |
| Tape burst (a run of same-side prints) | Dec 2026 | 2026 trade prints | At most 1.44 bps before fees | Flips sign out of sample |
| Fade a swept swing level | Dec 2026 | All of 2026, 1m to 1h | −10 to −15 bps after fees on every timeframe | Negative before fees; the poke tends to continue |
| Go with a break of a swing level | Dec 2026 | All of 2026 | Up to +10 bps before fees on 15m | Under the cost |
| Linear-regression-line model (X post) | Dec 2026 | ETH, BTC, SOL, XRP | About 50% wins at 1:1 | Negative after fees on all four |
| Quick-profit exit (close at the first profit after fees) | Dec 2026 | 2,887 live paper trades | Win rate 55%, profit factor 0.42 to 0.64 | Wins shrink to $0.25, losses stay $0.73; exits do not fix entries |
| Quick profit and quick cut together | Dec 2026 | Same | Profit factor 0.27 to 0.56 | Same |
| With the last hour in an active hour | Dec 2026 | All of 2026 | +1.6 bps before fees; +13 on the 16 days it was found in | A two-week trend, not an edge |
| Agreement between scanners | Dec 2026 | 778 five-minute windows | +2.2 bps before fees when 80% agree | Under the cost |
| Sweep + IFVG + CISD retest, 1m to 15m | Dec 2026 | All of 2026 | −0.51 R on 1m to −0.08 R on 15m | Stops of 19 to 89 bps are too close to the cost |
| Sweep + IFVG + CISD retest, 30m | Dec 2026 | Jan to Sep 2026 | +15.8 bps after fees | Negative in the first half and without its five best days |
| Sweep + IFVG + CISD retest, 1h | Dec 2026 | Jan to Sep 2026 | +35.2 bps after fees over 111 trades | Negative in the second half (−7.4 bps). On a price series with 5,100 minutes missing it passed training and then lost 134 bps a trade on the holdout |
| 20-bar breakout on 4h (2 ATR stop, 4 ATR target) | Dec 2026 | Jan to Sep 2026 | −58.0 bps after fees | Negative in both halves |
| Trend, gap pullback, reclaim and retest: scalp 1h → 15m → 1m | Dec 2026 | Jan to Sep 2026 | −5.5 bps after fees over 883 trades | Negative in both halves |
| Same model: day 4h → 1h → 5m | Dec 2026 | Jan to Sep 2026 | −0.3 bps after fees over 181 trades | Break-even at normal fees, −7.5 bps at double; negative without its five best days |
| Same model: swing daily → 4h → 1h | Dec 2026 | Jan to Sep 2026 | −76.1 bps over 19 trades | Too few trades to judge, and negative |
| Funding, one leg around the settlement (30 min each side) | Dec 2026 | Jan to Sep 2026, 743 settlements | +2.0 bps before fees including the funding, −9.8 after | Funding is about 0.6 bps a settlement against 11.8 bps to get in and out |
| Funding difference, Delta against Binance, both legs | Dec 2026 | All of 2026 | +2.2% to +2.8% of one leg for the year | All of it from one stretch in Q1; zero since July, so nothing to judge on the holdout. Needs capital on two venues |
| Funding on Delta alone (short the perpetual, hold spot) | Dec 2026 | All of 2026, 1,081 settlements | 5.2% of position size for the year, positive 83% of the time | Not dead, but small: about 2.6% a year on the capital for both sides, before venue risk |
| Follow Binance when Delta lags by 2 bps in a minute | Dec 2026 | All of 2026, 17,890 signals | +1.4 bps before fees; zero entered a minute later | Under the cost, and the +1.4 is mostly Delta's stale last price |
| Follow Binance on 5-second moves | Dec 2026 | 1 to 10 Dec 2026, 172,785 steps | Delta makes 8.99 of Binance's 9.25 bps in the same 5 seconds; nothing after | No lead at 5 seconds; any lead is faster than this bot can act |
| Scanner signals mixed with price context and each other, followed or faded | Dec 2026 | 475,321 signals, Jan to Dec 2026 | 46,815 combinations; holdout median +0.3 bps before fees | Training found fewer good combinations than chance (80 against 126), and 2 held up |
| Trade flow and price states at 5 seconds | Dec 2026 | 5.98 million steps, all of 2026 | Strongest single reading about 1 bp; 0 of 13 chosen states held up | Nothing above chance before fees |
| Order-book imbalance at 1 second | Dec 2026 | 1.12 million seconds, 12 to 27 Dec 2026 | +0.13 / −0.10 bps over 5 seconds, in nearly every hour | Real but a third of a tick; needs a round-trip fee near 0.2 bps against 2.36 |
| Book and momentum readings on 45 other perpetuals | Dec 2026 | About one day each | Spreads of 1 to 24 bps; nothing consistent | Not dead, not judged: one day of data |
| 5,806-strategy GitHub vault (X post) | Dec 2026 | File list and samples | Not tested | Scraped write-ups with no fees, dates or numbers; mostly moving-average variants |

## What the dead ideas have in common

- Signals read from price bars alone sit near zero before fees on 1m to 15m, so the cost decides the result.
- Results improve as the stop widens past about 100 bps, and then run out of trades.
- A result found on two weeks of data has not once survived the full year.
- On ETH the predictable part of the next move is at most about 1 bp in every source tested (bars, scanner signals, trade flow, order book, Binance), against a cheapest round trip of 2.36 bps.

## Not yet tested

- Breakouts on daily bars with a resting limit entry (the Trend Paper desk trades a form of this).
- Deeper order-book levels and liquidations as the signal (only the best bid and ask sizes were tested).
- The other perpetuals with more than a day of quotes.
