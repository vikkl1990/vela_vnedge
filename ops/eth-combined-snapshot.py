"""Read-only snapshot of an independent ETH Paper window. Redirect stdout to private controls.gz."""
import gzip
import json
from pathlib import Path
import sqlite3
import sys
import time

root = Path(sys.argv[1]).resolve()
pulse = sys.argv[2:] == ['--pulse']
five = len(sys.argv) == 5 and sys.argv[-1] == '--five'
live = len(sys.argv) == 4 and sys.argv[-1] == '--live'
if pulse:
    end = int(time.time()*1000)
    start = end - 3600000
elif live:
    start, end = int(sys.argv[2]), int(time.time()*1000)
else:
    start, end = map(int, sys.argv[2:4] if five else sys.argv[2:])
if (sys.stdout.isatty() and not pulse) or not 0 < start < end <= time.time()*1000:
    raise ValueError("Expected a bounded historical window and redirected output")
config = json.loads((root/'config.json').read_bytes())
if not (config['runtimeProfile'] == 'eth-scalping' and config['symbols'] == ['ETHUSD']
        and config['execution']['mode'] == 'paper' and config['execution']['allowProduction'] is False
        and config['ethScannerPaper']['independentSides'] is True):
    raise ValueError('Requires independent ETH Paper')
db = sqlite3.connect((root/'vnedge.db').as_uri()+'?mode=ro', uri=True, timeout=3)
db.row_factory = sqlite3.Row
db.execute('begin')


def rows(sql, *args):
    return [dict(r) for r in db.execute(sql, args)]


if live:
    db.execute('SELECT id FROM positions LIMIT 1').fetchone()
    end = int(time.time()*1000)+1
data = dict(start=start, cutoff=end)
if live:
    data['live'] = True
data['assigned'] = sorted([s, p['tf']] for s, v in config['scanners'].items()
                          if v['enabled'] for p in v.get('pairs', []) if p['symbol'] == 'ETHUSD')
data['runs'] = rows("""SELECT scanner_id,tf,bar_closed_at,queue_ms,delivered_at,ok FROM scanner_run_timing
 WHERE bar_closed_at>=? AND bar_closed_at<? AND symbol='ETHUSD' ORDER BY bar_closed_at,id""", start, end)
data['signals'] = rows("""SELECT id,position_id,scanner_id,symbol,tf,side,kind,at,bar_time,action,price,sl,
 CASE WHEN scanner_id='strat-trap-vwap-engine-author-native' AND json_valid(message)
 THEN json_object('version',json_extract(message,'$.v'),'event',json_extract(message,'$.action'),
 'pattern',json_extract(message,'$.pattern'),'origin',json_extract(message,'$.setupTime'),
 'fallback',json_extract(message,'$.fallback')) END AS setup
 FROM signals WHERE symbol='ETHUSD' AND kind='entry' AND at>=? AND at<? ORDER BY at,id""", start, end)
if pulse:
    data['open'] = rows("""SELECT scanner_id,tf,side FROM positions WHERE bt=0 AND
        symbol='ETHUSD' AND status='open' AND qty_open>0""")
    db.close()
    print(json.dumps(data, allow_nan=False))
    sys.exit(0)
scope = f"bt=0 AND symbol='ETHUSD' AND entry_at>={start} AND entry_at<{end}"
closed = scope + f" AND status='closed' AND exit_at<{end}"
if live:
    closed = scope + " AND status IN ('closed','open')"
ids = f"(SELECT id FROM positions WHERE {closed})"
data['positions'] = rows("SELECT * FROM positions WHERE " + closed + " ORDER BY entry_at,id")
data['unfinished'] = rows("SELECT id,scanner_id,tf,side,entry_at FROM positions WHERE " + scope +
                          " AND status IN ('open','closed') AND (exit_at IS NULL OR exit_at>=?)", end)
if five:
    # Rebuild exposure from timestamped fills, including carried and still-open positions.
    # No current marks, final outcomes or balances are passed to the decision planner.
    data['inventory'] = rows("""SELECT p.id,p.scanner_id,p.tf,p.side,p.contract_value,
     json_extract(p.fills,'$.marginLeverage') lev,p.policy_id,o.id order_id,o.at,o.price,o.qty,o.reason
     FROM positions p JOIN orders o ON o.position_id=p.id WHERE p.bt=0 AND o.bt=0 AND
     p.symbol='ETHUSD' AND o.symbol='ETHUSD' AND p.entry_at<? AND (p.exit_at IS NULL OR p.exit_at>=?)
     AND o.qty>0 AND o.at<? ORDER BY o.at,o.id""", end, start, end)
    data['strat'] = rows("""SELECT id,message FROM signals WHERE symbol='ETHUSD'
     AND scanner_id='strat-trap-vwap-engine-author-native' AND tf='1m' AND kind='entry'
     AND action='opened' AND at>=? AND at<?""", start, end)
for table in ('evidence_flags', 'execution_accounting', 'entry_execution',
              'paper_stop_amendments', 'paper_execution_positions', 'orders'):
    data[table] = rows("SELECT * FROM " + table + " WHERE position_id IN " + ids)
policies = "(SELECT policy_id FROM positions WHERE id IN " + ids + ")"
data['trade_policies'] = rows("SELECT * FROM trade_policies WHERE id IN " + policies)
data['scanner_source_versions'] = rows("SELECT * FROM scanner_source_versions WHERE hash IN "
                                       "(SELECT source_hash FROM trade_policies WHERE id IN " + policies + ")")
data['decisions'] = rows("""SELECT signal_id,at,json_extract(snapshot,'$.policyId') policy,
 json_extract(snapshot,'$.quote.bestBid') bid, json_extract(snapshot,'$.quote.bestAsk') ask,
 json_extract(snapshot,'$.quote.quoteAt') quote_at, json_extract(snapshot,'$.quote.quoteExchangeAt') exchange_at,
 json_extract(snapshot,'$.reference') reference, json_extract(snapshot,'$.scannerStop') stop,
 json_extract(snapshot,'$.scannerTargets') targets, json_extract(snapshot,'$.market.tickSize') tick
 FROM decision_trace WHERE book=0 AND stage='received' AND at>=? AND at<? AND symbol='ETHUSD'""", start, end)
# All competing account fills reserve liquidity, including trades opened before the cut.
data['entry_fill_evidence'] = rows("SELECT * FROM entry_fill_evidence WHERE book=0 AND at>=? AND at<?",start,end)
data['paper_exit_intents'] = rows("""SELECT * FROM paper_exit_intents WHERE book=0 AND id IN
 (SELECT intent_id FROM paper_exit_reports WHERE at>=? AND at<?)""",start,end)
data['paper_exit_reports'] = rows("""SELECT r.* FROM paper_exit_reports r JOIN paper_exit_intents i ON i.id=r.intent_id
 WHERE i.book=0 AND r.at>=? AND r.at<?""",start,end)
vol = " FROM paper_target_volume WHERE symbol='ETHUSD' AND used>0 AND received_at>=? AND received_at<?"
data['paper_target_volume'] = rows("SELECT *"+vol,start,end)
data['paper_target_allocations'] = rows("SELECT * FROM paper_target_allocations WHERE symbol='ETHUSD' "
                                        "AND print_key IN (SELECT print_key"+vol+")",start,end)
db.close()
with gzip.GzipFile(fileobj=sys.stdout.buffer, mode="wb", compresslevel=1) as out:
    out.write(json.dumps(data,allow_nan=False).encode())
