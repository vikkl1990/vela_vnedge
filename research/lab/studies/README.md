# One-off studies

Scripts behind the entries in `../findings.json`. They are not part of the nightly run: each needs data the lab does not hold. Point `LAB_STUDY_DATA` at a folder with the inputs and run with Python 3 (no packages needed).

| Script | Inputs under `LAB_STUDY_DATA` | Finding |
|---|---|---|
| `scanner_mix.py` | `year/events-q1..4/*.json` (entry events from the year replay), `flow1m.csv`, `sweep/recent1m.csv` (one-minute bars) | Scanner signals, mixed and matched |
| `flow5s.py` | `bars5s.csv` (5-second bars: time, close, buy volume, sell volume, trades, high, low) | Trade flow and price at 5 seconds |
| `extract_book.js` | Run on the VM: reads `/opt/vnedge/data/replay/*.ndjson.gz` and writes one row a second (best bid, ask, sizes, buy and sell volume) | Input for the next two |
| `book1s.py` | `chartfix/eth_book_1s.csv` from the extractor | Order book at 1 second |
| `altbook.py` | `chartfix/alt_book_1s.csv` (the extractor with the symbol filter inverted and a symbol column) | Other perpetuals |
| `breakout.py`, `breakout_hold.py` | `<SYMBOL>_1m.csv` per market (time, open, high, low, close, volume) and `products.json` (tick and spread per market) | Volume breakout of the prior 20-bar range; the second script shows the holdout for the one combination that passed |

All of them choose on a training span and look at the holdout once. Results are before fees, except the breakout study, which is after fees and spread.
