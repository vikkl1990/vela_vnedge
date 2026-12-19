"""Read a private, closed-window ETH Paper signal extract for timeframe research."""
import gzip
import json
from pathlib import Path
import sqlite3
import sys
import time


def snapshot(data, start, through):
    config = json.loads((data / 'config.json').read_bytes())
    if (config['runtimeProfile'] != 'eth-scalping' or config['execution']['mode'] != 'paper'
            or config['execution']['allowProduction'] is not False or config['symbols'] != ['ETHUSD']):
        raise ValueError("Expected ETH Paper")
    if not 0 < start < through <= time.time()*1000:
        raise ValueError("Historical window required")
    db = sqlite3.connect((data/'vnedge.db').resolve().as_uri() + '?mode=ro', uri=True, timeout=3)
    db.row_factory = sqlite3.Row
    db.execute("BEGIN")
    try:
        signals = [dict(s) for s in db.execute("""
            SELECT id,scanner_id,symbol,tf,at,bar_time,side,source,price,sl,action,position_id
            FROM signals WHERE symbol='ETHUSD' AND kind='entry' AND at>=? AND at<?
            ORDER BY at,id""", (start, through))]
        clocks = {}
        for r in db.execute("""
                SELECT scanner_id,tf,bar_closed_at,delivered_at,ok,queue_ms
                FROM scanner_run_timing WHERE symbol='ETHUSD' AND bar_closed_at>=?
                    AND bar_closed_at<? ORDER BY id""", (start-1800000, through)):
            key = (r['scanner_id'], r['tf'], r['bar_closed_at'])
            if r['ok'] and r['delivered_at']:
                clocks[key] = (r['delivered_at'], r['queue_ms']) if key not in clocks else (None, None)
        for s in signals:
            tf = s['tf']
            if tf not in ('1m', '3m', '5m', '15m', '30m'):
                continue
            key = (s['scanner_id'], tf, s['bar_time'] + 60000*int(tf[:-1]))
            s['delivered'], s['queue'] = clocks.get(key, (None, None))
        return dict(start=start, through=through, signals=signals)
    finally:
        db.close()


if __name__ == '__main__':
    if sys.stdout.isatty():
        raise ValueError('Redirect into private storage')
    _, path, start, end = sys.argv
    result = snapshot(Path(path), int(start), int(end))
    sys.stdout.buffer.write(gzip.compress(json.dumps(result, allow_nan=False).encode(), compresslevel=1))
