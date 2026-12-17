"""Export retained ETH Paper controls and sealed execution depth for offline tests.

python3 ops/eth-trial-snapshot.py data new-private-directory
node ops/eth-entry-review.mjs new-private-directory/controls.gz
node ops/eth-retreat-replay.mjs new-private-directory/{controls,tape}.gz
"""
import gzip
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import time

os.umask(0o077)
source, dest = map(Path, sys.argv[1:])
dest.mkdir(mode=0o700, exist_ok=False)
db = sqlite3.connect((source / 'vnedge.db').resolve().as_uri() + '?mode=ro', uri=True, timeout=3)
db.row_factory = sqlite3.Row
db.execute("BEGIN")


def query(sql):
    return [dict(r) for r in db.execute(sql)]


snapshot = {'cutoff': int(time.time()*1000)}
subject = "bt=0 AND symbol='ETHUSD' AND status IN ('closed','open')"
positions = "(SELECT id FROM positions WHERE " + subject + ")"
snapshot['positions'] = query("SELECT * FROM positions WHERE " + subject + " ORDER BY entry_at,id")
for table in ('entry_fill_evidence', 'evidence_flags', 'execution_accounting', 'entry_execution', 'paper_exit_intents'):
    snapshot[table] = query("SELECT * FROM " + table + " WHERE position_id IN " + positions)
snapshot['trade_policies'] = query(
    "SELECT * FROM trade_policies WHERE id IN (SELECT policy_id FROM positions WHERE id IN " + positions + ")"
)
snapshot['scanner_source_versions'] = query(
    "SELECT * FROM scanner_source_versions WHERE hash IN "
    "(SELECT source_hash FROM trade_policies WHERE id IN "
    "(SELECT policy_id FROM positions WHERE id IN " + positions + "))"
)
snapshot['signals'] = query(
    "SELECT id,position_id,scanner_id,symbol,tf,side,kind,at,bar_time,action,message,price "
    "FROM signals WHERE id IN (SELECT signal_id FROM positions WHERE id IN " + positions + ")"
)
db.close()
closed = [r for r in snapshot['positions'] if r['status'] == 'closed']
first = min(r['entry_at'] for r in closed)
last = max(r['exit_at'] for r in closed)
with gzip.open(dest/'controls.gz', 'xb', compresslevel=1) as f:
    f.write(json.dumps(snapshot, allow_nan=False).encode())

latest = 0
with gzip.open(dest/'tape.gz.partial', 'xb', compresslevel=1) as tape:
    for name in sorted((source/'replay').glob('segment-*.json')):
        stamp = int(name.name.split('-')[1])
        if stamp < first-240000 or stamp > last+240000:
            continue
        meta = json.loads(name.read_bytes())
        data = name.with_suffix('.ndjson.gz').read_bytes()
        if hashlib.sha256(data).hexdigest() != meta['sha256']:
            raise ValueError('Unverified segment ' + name.name)
        for line in gzip.decompress(data).splitlines():
            if b'maker-execution-depth' not in line:
                continue
            row = json.loads(line)
            if row['source'] == 'maker-execution-depth' and row['symbol'] == 'ETHUSD' and row['kind'] != 'trade':
                latest = max(latest, row['receivedAt'])
                tape.write(line+b'\n')
if latest < last:
    raise RuntimeError('Latest control has no sealed depth through exit')
(dest/'tape.gz.partial').rename(dest/'tape.gz')
print(len(closed), 'closed controls. Keep these private research files outside the checkout.')
