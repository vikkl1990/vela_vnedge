"""Export ETH Paper receipts and capital snapshots for an offline reserve study."""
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
            and cfg['ethScannerPaper']['independentSides'] is True
            and 0 < start < end <= int(time.time() * 1000)):
        raise ValueError('Expected a historical independent ETH Paper interval')
    db = sqlite3.connect((root / 'vnedge.db').resolve().as_uri() + '?mode=ro', uri=True, timeout=3)
    db.row_factory = sqlite3.Row
    try:
        db.execute('BEGIN')
        positions = []
        for row in db.execute("""
            SELECT id, signal_id, scanner_id, tf, side, entry_at, entry_price, qty, contract_value,
                   sl_original, policy_id, fills
            FROM positions WHERE bt=0 AND symbol='ETHUSD' AND entry_at<?
            AND (exit_at IS NULL OR exit_at>=?) ORDER BY id""", (end, start)):
            p = dict(row)
            details = json.loads(p.pop('fills'))
            p['lev'] = details['marginLeverage']
            p['receipts'] = [f for f in details['fills'] if f['at'] < end]
            positions.append(p)
        receipts = [dict(row) for row in db.execute("""
            SELECT signal_id, at, json_extract(snapshot,'$.capital') cash FROM eth_agent_calls
            WHERE leg='entry' AND at>=? AND at<? AND json_extract(snapshot,'$.capital') IS NOT NULL
            ORDER BY at,signal_id""", (start, end))]
        return dict(positions=positions, receipts=receipts, start=start, end=end)
    finally:
        db.close()


if __name__ == '__main__':
    if sys.stdout.isatty():
        raise ValueError('Redirect the private snapshot to a file')
    result = snapshot(Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]))
    sys.stdout.buffer.write(gzip.compress(json.dumps(result, allow_nan=False).encode()))
