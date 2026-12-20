"""Read-only ETH Paper supplement to the private eth-agent-study tape."""
import gzip
import json
from pathlib import Path
import sqlite3
import sys
import time

def snapshot(root, start, end):
    cfg = json.loads((root / 'config.json').read_bytes())
    if not (cfg['runtimeProfile'] == 'eth-scalping' and cfg['symbols'] == ['ETHUSD']
            and cfg['execution']['mode'] == 'paper' and cfg['execution']['allowProduction'] is False
            and 0 < start < end < time.time() * 1000):
        raise ValueError('Expected a historical ETHUSD Paper window')
    db = sqlite3.connect((root / 'vnedge.db').resolve().as_uri() + '?mode=ro', uri=True, timeout=3)
    db.row_factory = sqlite3.Row
    db.execute('BEGIN')

    def read(sql, since=start-300000):
        return [dict(x) for x in db.execute(sql, (since, end))]
    try:
        signals = read("""SELECT id,position_id,scanner_id,symbol,tf,at,bar_time,kind,side,source,price,sl,tp,label,action
            FROM signals WHERE symbol='ETHUSD' AND kind IN ('entry','exit') AND at BETWEEN ? AND ?
            ORDER BY at,id""")
        traces = read("""SELECT signal_id id,stage,at,position_id,
            CASE WHEN stage='received' THEN snapshot END packet FROM decision_trace
            WHERE book=0 AND symbol='ETHUSD' AND stage IN ('received','pending','filled','cancelled','rejected')
            AND at BETWEEN ? AND ? ORDER BY at,id""")
        for x in traces:
            packet = x.pop('packet')
            if packet:
                data = json.loads(packet)
                x['packet'] = {k: data.get(k) for k in (
                    'policyId','sourceHash','signalAt','scannerStop','scannerTargets','market',
                    'quote','executionPlan','side','sizeScale')}
        ids = sorted({x['packet']['policyId'] for x in traces if x.get('packet') and x['packet']['policyId']})
        policies = [dict(x) for x in db.execute(
            """SELECT id,source_hash,snapshot FROM trade_policies
            WHERE id IN (SELECT value FROM json_each(?))""", (json.dumps(ids),))]
        sources = [dict(x) for x in db.execute(
            """SELECT hash,source FROM scanner_source_versions
            WHERE hash IN (SELECT value FROM json_each(?))""",
            (json.dumps(sorted({p['source_hash'] for p in policies})),))]
        return dict(start=start, end=end, signals=signals, traces=traces, policies=policies, sources=sources,
                    equity=read("""SELECT at,equity,realized FROM equity WHERE scanner_id IS NULL
                                 AND at BETWEEN ? AND ? ORDER BY at,id"""),
                    funding=read("""SELECT at,rate,mark,status FROM funding_settlements
                                 WHERE symbol='ETHUSD' AND at BETWEEN ? AND ? ORDER BY at"""),
                    halts=read("SELECT at,reset_at FROM risk_halts WHERE reset_at>=? AND at<=?"),
                    exposure=read("""SELECT id,entry_at,exit_at,side FROM positions WHERE symbol='ETHUSD'
                                 AND bt=0 AND (exit_at IS NULL OR exit_at>=?) AND entry_at<=?""", start))
    finally:
        db.close()

if __name__ == '__main__':
    if sys.stdout.isatty():
        raise ValueError('Redirect into private storage')
    _, directory, start, end = sys.argv
    payload = snapshot(Path(directory), int(start), int(end))
    sys.stdout.buffer.write(gzip.compress(json.dumps(payload, allow_nan=False).encode(), compresslevel=1))
