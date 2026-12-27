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
| Sweep + IFVG + CISD retest, 1h | Dec 2026 | Jan to Sep, then the holdout | +36.0 bps in training; −134.1 bps on 39 holdout trades | Passed training, failed the holdout |
| 20-bar breakout on 4h (2 ATR stop, 4 ATR target) | Dec 2026 | Jan to Sep 2026 | −58.0 bps after fees | Negative in both halves |
| Trend, gap pullback, reclaim and retest: scalp 1h → 15m → 1m | Dec 2026 | Jan to Sep 2026 | −5.5 bps after fees over 883 trades | Negative in both halves |
| Same model: day 4h → 1h → 5m | Dec 2026 | Jan to Sep 2026 | −0.3 bps after fees over 181 trades | Break-even at normal fees, −7.5 bps at double; negative without its five best days |
| Same model: swing daily → 4h → 1h | Dec 2026 | Jan to Sep 2026 | −76.1 bps over 19 trades | Too few trades to judge, and negative |
| 5,806-strategy GitHub vault (X post) | Dec 2026 | File list and samples | Not tested | Scraped write-ups with no fees, dates or numbers; mostly moving-average variants |

## What the dead ideas have in common

- Signals read from price bars alone sit near zero before fees on 1m to 15m, so the cost decides the result.
- Results improve as the stop widens past about 100 bps, and then run out of trades.
- A result found on two weeks of data has not once survived the full year.

## Not yet tested

- Funding carry (hold the perpetual against spot or another venue and collect funding).
- The price lead of larger exchanges over Delta.
- Breakouts on daily bars with a resting limit entry (the Trend Paper desk trades a form of this).
