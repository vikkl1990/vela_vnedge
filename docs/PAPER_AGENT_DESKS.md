# Paper platform

The [original post](https://x.com/TGweb3333/status/2134224218921590975) and [PumpGrok](https://github.com/swcstudiospace/PumpGrok#readme) supply the role names. Their reported results and thresholds are outside the acceptance criteria.

## Current deployment

Open **Platform** at `/` or `/platform` for signals, positions and recent fills. Filters narrow the display only. ETH Scalper (`/eth-scalping`) and ETH Paper (`/desks/eth`) use the same account. Meme perpetuals (`/desks/meme`) and Solana spot (`/desks/solana`) each have their own execution service, ledger and balance. The platform keeps USD and USDC separate. It displays the newest verified receipts available in the individual snapshots. A missing desk does not contribute zeroes to the view.

The [desk routes](../server/src/isolation/deskRoutes.ts) run in the authenticated reporting API. Entry controls are per account and require trade permission. Solana and Meme use separate local sockets. An ETH pause leaves the other desks running. Each desk's exits continue during an entry pause. Solana and Meme cancel outstanding entry requests on pause. The Meme [continuous research monitor](../ops/meme_lab/README.md) has no order authority.

### ETH decision review

1. Select a timeframe and direction. The wheel shows ten current observations. Expand a decision to see what was available at that decision, its native outcome, the latest protective reading where available and reconciled order details. The display keeps up to 16 recent rows per timeframe plus active orders, open positions and the last verified fill for that timeframe. The source ledger is bounded as described below.
2. [Priority](../server/src/desks/ethRanking.ts) counts six observations at entry. A recognized setup, aligned context, volume with RSI, executed flow, displayed depth and support from other signals each count once. Missing inputs, seed history, wrong context or invalid stops give no score. Ranking stays inside each close and never reallocates margin. A capacity overlap counts a shared close, even if funds were committed at different times.
3. Use **Strategy comparison** to choose a time window and a scanner or timeframe. The [historical experiment](../ops/paper-desk-study.mjs) rechecks the independent [entry lab](ETH_ENTRY_LAB.md) receipts. The first available book, a pullback and a reclaim after a stop or reversal compete with the original scanner fill. A changed entry retains the native exits. A separately confirmed retreat after a failed target can replace a native exit only when the entry is unchanged. The independent capital experiment withholds scores below three, records missed winners and assigns zero return to freed margin. No blocked trade earns hypothetical profit. Diagnostic runs always have `promotionEligible: false`.

Reproduce with Node 24 and Python 3. Supply one or more non-overlapping pairs of snapshot and completed attempt directories from the entry lab. Export a private JSON array of `signal_id AS id, scanner, tf, side, policy, source, at, recorded, bar_close, snapshot` from the matching entry rows of `eth_agent_calls` for the current agent version. Use a read-only transaction and preserve the export with the underlying evidence.

```sh
umask 077
node --no-warnings ops/paper-desk-study.mjs "$private/report" "$private/eth-calls.json" "$snapshot" "$attempt" "$later" "$laterAttempt"
node --no-warnings --test ops/paper-desk-study.test.mjs server/src/desks/*.test.ts
npm run test:browser --workspace=dashboard -- paperDesks.spec.ts
```

Use `VNEDGE_PAPER_STUDY` in the isolated API for the absolute path to the resulting study.json. A missing or invalid report clears the comparison. It has no effect on admissions, stops, quotas, risk caps or fee handling.

### Solana spot Paper and research

The [isolated observer](../server/src/desks/solanaService.ts) uses [Raydium CPMM state](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/states/pool.rs), [pool fee rounding](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/curve/fees.rs) and [confirmed account reads](https://solana.com/docs/rpc/http/getmultipleaccounts). GeckoTerminal listings are discovery only. The price universe is a rotating sample of up to 12 classic SPL/USDC pools per batch. It prioritizes pending and held assets. Sampled signers can be intermediaries. The largest account sample cannot establish beneficial ownership. Missing holder data, including public RPC rate limits, blocks the screened signal.

The [Solana Paper executor](../server/src/desks/solanaPaper.ts) starts with 100 simulated USDC and can hold one 10 USDC position. It uses the existing strict screen. Require at least 1,000 USDC in reserve, valid token authorities, at least 90% LP burn, at least ten sampled owners, the largest ten at or below 40%, creator absent from the sample, two distinct observed buying signers and at least 1 USDC inflow with falling token reserves. A new observation must still meet the safety requirements at entry. Missing data can leave the account flat indefinitely.

Both research trials remain separate. The open inflow benchmark and the screened trial cannot fund the Paper ledger. The common swap model charges pool fees plus an assumed 0.003 USDC per fill for network costs. Each fill requires a later confirmed slot requested at least 1.5 seconds after the signal. Buys expire after 30 seconds. A 3% net loss, 5% net gain or 180 second hold queues an exit. A manual close is bound to the open entry slot and follows the same later-observation requirement. Missing prices leave exposure unpriced and exits pending. Each sale uses at most 1% of observed token reserves. The final sale recognizes net after all costs. The model cannot guarantee transaction inclusion or actual network fees.

The background [Solana discovery pass](../server/src/desks/solanaDiscovery.ts) checks volume and liquidity pages every ten minutes. It uses confirmed pool state for scheduling, keeps held and pending pools first, and reserves observation slots for the most active qualifying pools. Discovery rankings cannot create signals or supply fill prices. The foreground sampler independently verifies each pool and its LP mint together. The issued amount excludes the 100 units withheld at [CPMM initialization](https://github.com/raydium-io/raydium-cp-swap/blob/master/programs/cp-swap/src/instructions/initialize.rs). At least 90% of those issued units must be removed. A [Burn & Earn](https://github.com/raydium-io/raydium-docs-v1/blob/main/user-flows/burn-and-earn.mdx) lock or an API percentage alone supplies no direct burn credit.

Solana's public RPC disables [getTokenLargestAccounts](https://solana.com/developers/docs/rpc/http/gettokenlargestaccounts). [MoltNode](https://moltnode.ag/solana) indexes public mint addresses at most once every 50 seconds for the service. The sampled addresses are ordered, deduplicated and limited to the largest 20. [getMultipleAccounts](https://solana.com/developers/docs/rpc/http/getmultipleaccounts) on Solana mainnet independently reads token owners, amounts, mint and pool at a confirmed slot no earlier than the index. The three-minute proof window starts when this verification finishes. Stale, unavailable or mismatched evidence cannot qualify an entry. Check `holderProof`, `holderError` and `lp` on journal observations to diagnose coverage. A verified burn can still fail the owner concentration or two-buyer requirements.

Install `solanaFeed.ts`, `solanaDiscovery.ts`, `solanaLab.ts`, `solanaPaper.ts` and `solanaService.ts` under `/opt/vnedge-solana-paper` with [the dedicated unit](../ops/vnedge-solana-paper.service). Set `VNEDGE_SOLANA_VIEW=/run/vnedge-solana-paper/solana.json` in the reporting API. The 45 second freshness limit applies to the dashboard and its commands. Keep the journal and WAL together in backups. Monitor storage before the 512 MiB main database limit. On exhaustion the service stops without deleting evidence.

Run `node ops/solana-paper-audit.mjs /absolute/path/to/solana-paper-v1.db` with read access to a current Paper journal. It verifies the entry and fill observations, buyer and holder evidence, fees, remaining stock and cash. The empty state explicitly reports that the first Paper fill is pending. Run `node --test ops/solana-paper-audit.test.mjs server/src/desks/solana*.test.ts` to exercise the writer and verifier on isolated fixtures.

The writer commits observations, Paper state and receipt evidence atomically. The account restores the last committed order and inventory, while only research replays all prior samples. The last 48 forward decisions are retained in the account snapshot. Verify that the account slot matches the latest observation before activation. Keep the last compatible writer with the journal. An older research-only writer would advance observations without updating Paper state.

### Release and rollback

The December 23 release uses `99-unified-paper.conf` for the reporting API on the matching engine checkout. The launcher falls back to the checked-out API after the base revision changes. Include the new desk routes and control isolation in any replacement checkout. Keep the reporting environment variables, earlier hashed assets and the prior dashboard index. To revert the dashboard, restore its index. To revert the reporting API, remove only that drop-in, reload systemd and restart `vnedge-api`. The older API cannot display Solana Paper. No ETH engine restart, change of execution mode or purse reset is required.

## Original scope for phases 1 and 2

Open **ETH Paper → Agents** at `/eth-scalping/agents?tf=1m`. Select a timeframe and optionally focus one assigned scanner. The execution cards identify the latest tracked entry, all matched open positions in scope and the most recent matched fill. These can belong to different signals. Expand a decision to see its own orders. Use the journal for older trades and complete accounting.

The [isolated API](../server/src/isolation/apiIndex.ts) starts the [observer](../server/src/isolation/ethAgents.ts) even with no dashboard open. The ten [role calculations](../server/src/isolation/ethAgentRoles.ts) are deterministic. They share the execution mirror, never call a language model and have no control over admissions or exits. The RISK card explains the engine's recorded disposition. The liquidity warning compares sizes at the top ten levels in adjacent fresh samples and flags a fall of at least half on either side. This is a display rule only. Order flow needs a complete minute after a disconnect. ETH book and tape readings describe current conditions across the market. They cannot be read as contemporaneous evidence for a past entry.

The authenticated GET at `/api/paper/eth/agents?tf=1m` accepts an optional `scanner` ID. One snapshot every 1.5 seconds covers all five frames. The page polls every two seconds and expires old snapshots. A profile, mode or writer mismatch disables the monitor. An unavailable mirror clears the display. A compact status line in the API journal reports live scan counts and the latest matched order.

The [ledger reader](../server/src/isolation/ethAgentLedger.ts) reconstructs recent decisions from committed ETH Paper rows. The bounded query reads the last 1,200 signal IDs and links active positions and positions affected by the last 80 order IDs. The view includes up to 24 recent decisions from the last day plus active or pending positions and the latest matched fill. The last 30 role changes per selection are held in memory and reset on API restart or feed loss. These observations have no authority to create orders or supply execution evidence. The Solana desk, external AI commentary and automatic policy changes remain outside this release.

For verification run `node --test server/src/isolation/ethAgents.test.ts` and `npm run test:browser --workspace=dashboard -- ethAgents.spec.ts`. An API-only deployment must use the same engine sources as the running process. Keep the normal build guard enabled. On the initial Hyderabad deployment the service override `98-eth-agents.conf` selects the staged API only for the original engine revision. Remove that override on the next coordinated checkout of this feature, reload systemd, and use the regular API entry point. To roll back just this deployment, restore the saved dashboard index, remove that override, reload systemd and restart only vnedge-api.

## Target design for both desks

One dashboard offers **ETH Paper** and **Solana Paper**. The selected desk scopes every subscription, chart, decision, fee, position and P&L figure. Switching desks clears the previous data and ignores late responses from it. A desk outage shows its last observed time and leaves the other desk available.

Select a setup to see the observations available at decision time, which rule decided it, any order and remaining quantity, and the evidence behind each fill. A blocked row links directly to the conflicting position, reservation or missing observation. An active exit with no executable price stays visible. The journal separates realized net P&L, open exposure, unpriced positions and hypothetical research.

## Isolation

| Boundary | ETH Paper | Solana Paper |
| --- | --- | --- |
| Market | Delta India ETHUSD, existing scanner assignments | One allowlisted launch or pool program initially, spot only |
| Capital | Existing ETH Paper purse and reservations | Separate simulated USDC purse, no borrowing or leverage |
| Writer | Existing Paper engine | New simulation service with its own database, process and checkpoints |
| Feed | Existing live price, depth, executions and scanner events | Read-only Solana events, verified pool state and size-specific quotes |
| Overload | Preserve current exit priority and scanner budget | Bound the discovery queue and reserve capacity for pricing open positions |
| Failure | ETH runs if the agent display or Solana fails | Missing pricing is visible and cannot create a simulated fill |

Share schemas, UI components and test fixtures. Keep separate credentials, storage quotas, queues, policies, backups and service identities. Never grant either agent process write access to the other book. Do not add tokens to the ETH symbol list, enable legacy incubator agents or create a second ETH book. Neither desk needs a wallet signer or an exchange order endpoint.

## Ten responsibilities per desk

Each role consumes timestamped observations and returns structured facts or an advisory note. The role names are the same across desks. Their data and decision rights differ.

| Role | ETH Paper | Solana Paper |
| --- | --- | --- |
| SCOUT | Identify an armed Willy or STRAT setup by scanner and frame | Detect a new pool, verify its program, mint and vaults |
| SIGNAL | Distinguish a price crossing from the native scanner confirmation | Measure swap activity and changes in independent buyers |
| WHALE | Describe large executed prints and 5s, 15s and 60s flow | Aggregate balances by owner and flag possible related flows separately |
| RUG | Flag feed gaps and sudden losses of displayed liquidity | Inspect mint and freeze authority, transfer restrictions, pool control and liquidity changes |
| SHILL | Compare displayed walls with trades, with no claim about trader identity | Compare social claims to confirmed activity. Treat posts and token metadata as untrusted data |
| SNIPER | Explain the native entry, stop and pending order | Estimate the price for the intended size and the route back to USDC |
| RISK | Report the existing engine decision including caps, conflicts and reserved margin | Apply the independent cash, exposure, concentration and supported-market policy |
| CHIEF | Link related frames and resolve one decision trace per native intent | Correlate pool events, deduplicate the opportunity and present the decision |
| EXIT | Track native protective exits, partial fills, targets and remaining quantity | Monitor executable proceeds, exits and unsellable inventory |
| JOURNAL | Reconcile signal, order, fill, fees, waiver and realized P&L | Keep route, pool state, amounts, costs, latency and residual inventory |

Run calculations in parallel over a shared snapshot within each desk. CHIEF cannot reverse a risk veto. An AI model can explain disagreements, summarize the day and propose tests asynchronously. It has no order tools or permission to change a policy. Pause or disconnect the model without blocking the engines. Stops and protective exits run independently of new-entry eligibility.

## ETH integration

1. Read the live observations from [WillyWatch](../server/src/execution/willyWatch.ts), [EthSetupWatch](../server/src/execution/ethSetupWatch.ts) and [IntrabarFlow](../server/src/orderflow/intrabar.ts). Preserve the coverage flag and reconnect gaps. Observe assigned 1m, 3m, 5m, 15m and 30m frames in parallel. Never wait for a higher frame before displaying the faster one.
2. Correlate each scanner, timeframe, native setup origin when available, candle, side and signal ID. Keep simultaneous frames distinct. Follow [ETH entry identity](../server/src/paper/ethEntryIdentity.ts) for filled 1m duplicates and [ETH lifecycle](../server/src/api/ethLifecycle.ts) for exact order and position links. A matching price alone proves nothing.
3. Leave admission and execution with [the engine](../server/src/paper/engine.ts) and [portfolio coordinator](../server/src/paper/ethPortfolio.ts). Keep valid stops, opposing reservations, risk caps, $50–$100 margin, 5×–50× leverage, fill evidence and ML RSI hold. Preserve cash reservations and fees on fills, including applicable waivers. Add no pre-entry profitability check, cooldown, voting threshold or new confirmation filter.
4. Read committed receipts incrementally. The dashboard lifecycle query is a bounded view, so recovery needs a durable cursor over the source records. Bound work per batch. Keep AI, full-ledger scans and external requests off the tick path. A missed observation produces an explicit gap. Historical recovery can rebuild a trace but can never submit an entry.

**First experiment.** When a 1m signal arrives, show the latest known 5m setup and its actual observation time. If the 5m event arrives later, show it as later evidence. Measure how often the 1m trade was already open, blocked by another position or closed before that event. Use the [timeframe study](ETH_TIMEFRAME_STUDY.md) to test exit ideas on chronologically separate samples. Report net after fees, stop losses avoided, profitable trades cut short, drawdown and missing evidence by scanner and frame. Do not promote the best historical variation automatically.

## Solana integration

1. Subscribe to [program logs](https://solana.com/developers/docs/rpc/websocket/logssubscribe). Verify successful transactions, instruction indices, expected accounts and pool state. Label provisional observations, deduplicate reconnects and reconcile slots before admitting a candidate. A replayed discovery may rebuild history only.
2. Key by cluster, program, pool and mint. Reject ambiguous symbols as identifiers. Check [token authorities and account owners](https://solana.com/developers/docs/tokens) and support only decoded token extensions. The [largest accounts endpoint](https://solana.com/developers/docs/rpc/http/gettokenlargestaccounts) returns 20 token accounts. Use an indexed owner distribution for concentration, identify pool vaults separately, and record denominator, exclusions and slot. Incomplete coverage stays unknown. Suspected common control stays an inference.
3. Start with one supported venue. Obtain a fresh buy quote and a reverse quote for the expected quantity using a read-only route such as [Jupiter quote requests without a taker](https://developers.jup.ag/docs/swap/order-and-execute). For unsupported pre-migration curves, show discovery only. No private keys, transaction generation, signature or broadcast.
4. Reserve simulated USDC atomically. At the modeled arrival time, use the first eligible subsequent state for that venue and size. Recompute proceeds from the verified pool or curve including price impact. Track fees already included in outputs, transfer costs and simulated network fees once. Record the source slot, quote time, model version, quantity and price. A quote alone cannot create a fill. Keep all amounts in integer base units with explicit decimals.
5. Handle partial exits against available liquidity. Carry residual tokens forward. Where a sell route disappears, show unresolved exposure and time unpriced. Never close at the last chart print or silently drop illiquid positions from results. Report a separate downside scenario for unpriced inventory.

The starting USDC budget, per-position and aggregate caps, quote validity, supported venues and holder policy are independent Solana settings. Leave new entries disabled until these have explicit, tested values. Do not inherit ETH leverage or copy the post's percentage rules.

## Decision contract and recovery

Each desk publishes a read-only event stream. A record contains desk ID, schema version, sequence, source event ID, source time, observed time, decision time, setup ID, role, policy version, outcome, reason code and evidence references. Carry the native signal, order, position and fill IDs when they exist. Solana additionally records slot, signature, instruction index, pool and mint. Keep per-desk stream cursors. Late events append a correction without changing what was known at decision time.

Distinguish **observed → confirmed → permitted or blocked → pending → partial or filled → exit pending → closed**. Include expiry and cancellation. Entry permission spends no cash on its own. A writer validates the desk, mode, remaining size and current risk state before committing a reservation. Deduplicate retries by intent and fill identity. Rebuild balances from committed records after a crash. Let outstanding exits resume before discovery. Never let an explanation, chart marker or model response stand in for an execution receipt.

## Delivery and checks

1. **ETH visibility.** Add a read-only decision timeline to the existing screen. Compare it to known fills, rejections and fees. Verify identical order decisions and no increase in busy-close queue delay or exit latency with the display attached. Test an AI timeout, duplicate ticks, an out-of-order 5m close and an interrupted feed.
2. **Independent Solana feed.** Bring up a separate service and store. Show live discoveries, verified owners, routes and reasons for missing evidence. Simulate restarts, duplicate logs, changed slots, stale quotes, unsupported token extensions, incomplete holder lists and a lost sell route. Stop the service and verify ETH keeps processing.
3. **Solana Paper fills.** Verify the simulator against recorded pool transitions including fees, partial fills and failed sells. Reconcile cash and inventory through recovery. Exercise simultaneous signals against a finite purse. Reject cross-desk messages and duplicate fills. Enable only the supported venue with a separate approved Paper policy.
4. **Measure contribution.** Compare proposed changes against each desk's own baseline on unseen time periods. Preserve all failed and unpriced outcomes. Publish decision latency, evidence coverage, net P&L, drawdown and fee attribution. Keep proposed policy changes separate from operational configuration.
