# ETH Paper scanner study

The dashboard's **All scanners** route is `/eth-scalping/scanners`. It joins the lightweight registry to the current configuration. The first screen includes every ETH Paper assignment even during a quiet close. Each timeframe opens the exact reader on the desk. The author views count publications, while Paper counts separate reader IDs. An author listing confers no execution permission. Zeiierman publication metadata comes from the public TradingView catalogue reviewed on 22 December 2026. Runtime installation and scheduling are checked separately.

## Replay

Run the study on a private snapshot outside version control. Only the dashboard assets form part of the UI release. No execution or scheduler module imports the study.

1. Use the independent ETH Paper snapshot tools for a common start and exclusive cutoff. The inputs are `controls.gz` from `eth-combined-snapshot.py --five`, `ledger.gz` from `eth-margin-snapshot.py`, `supplement.gz` from `eth-reversal-snapshot.py` and a later `verified.gz` from the combined snapshot in live mode. Include depth and execution-candle tape with warmup. Rebuild events from the exact controls file. Never infer deliveries from the existence of signals.
2. Verify the overlapping portions before combining archived data. In the December run, 32,466 delivery records agreed exactly. Use the earlier snapshot for the expired prefix only. Closed candles must have been received strictly before the query. The model export checks the digest and refuses incomplete delivery.
3. Use Node 24 and the existing Python quant environment. `split` and optional `validation` are UTC epoch milliseconds. The latter is the prior evaluation cutoff. Use a fresh private output directory.

```sh
umask 077
mkdir -p "$out"
node ops/eth-momentum-tape.mjs "$input/controls.gz" "$input/tape.gz" --from-window --through-cutoff | gzip -1 > "$input/events.gz"
node ops/eth-policy12.mjs extract "$input"
PYTHONPATH=ops python3 -m eth_quant.policy "$input" "$split"
node ops/eth-sweep-capital.mjs "$input" "$out" "$validation"
python3 ops/eth-sweep-report.py "$out"
```

Optional live files are produced by `eth-five-live.mjs` and `eth-combined-report.mjs --pulse`. They are separate from the simulations. The standalone report never loads an API or transmits trade data. The link to the live scanner directory opens the dashboard on request.

## What was tested

All eight combinations include the original signal stream and retain independent scanner, timeframe and direction slots. Scanner-only results use recorded receipts. Tests can change which trades get funded, when they close and therefore which trades contribute to realized net. Compare counts, open positions and eventual winners alongside win rate. Fees, recorded waivers and funding are included. Stress adds three seconds and five basis points against new market executions.

- **Liquidity sweep** uses a confirmed breach and reclaim of the preceding 20 bars, with a 35-bar history. The faster observations are 1m for 1m, 3m and 5m, 3m for 15m and 5m for 30m. Opposing sweeps observed after entry require a retreat in executable value. Aligned entries receive priority in the reserve experiment.
- **Winner protection** uses the previously specified twelve-model runner rule. It requires two adverse observations spanning at least two seconds after reaching 0.25R, a sufficient net giveback and a fresh post-delay depth fill. Strong runners are released to scanner management. A stop or a pending scanner exit has priority. Missing protection evidence keeps the original receipts and counts against qualification.
- **Capital reserve** tests keeping the final ticket for a recently unfunded opposite request when committed margin is at least two to one. It preserves funded trades and never nets opposing lots. Additional entries require actual available collateral, independent risk and age checks, the observed 5× sizing policy, whole contracts and $50–$100 initial margin. They use the existing bounded replacement order simulation. A missing replacement exit invalidates the downstream account path.

## Interpreting results

`continuous` uses a single account through the cutoff. `validation` starts from recorded balances at the earlier research cutoff. The latter overlaps the full sample. `followed` compares only hours where all eight variants completed under both delay settings. It resets balances to the original account each hour and follows unchanged trades beyond that hour to actual receipts. This diagnostic cannot prove portfolio returns. Within-hour tables censor open positions at each boundary.

The release screen groups closed controls by reader, timeframe, direction, source, policy and execution model. It preserves the existing evidence thresholds, requires matching base and stress triggers and blocks incomplete model coverage. Allocation requires independent portfolio qualification. No report changes settings. Keep all generated snapshots, position details and reports private.
