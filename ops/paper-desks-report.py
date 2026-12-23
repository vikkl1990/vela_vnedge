"""Render a self-contained, offline review using the audited CSV exports."""
from pathlib import Path
import csv
import datetime
import json
import sys

base = Path(sys.argv[1])
eth = base / 'final'


def read(file):
    with file.open() as stream:
        return list(csv.DictReader(stream))


def stamp(ms):
    dt = datetime.datetime.fromtimestamp(int(ms) / 1000, datetime.timezone.utc)
    return (dt + datetime.timedelta(minutes=330)).strftime('%d %b %H:%M:%S')


m = json.loads((base / 'meme-summary.json').read_text())
e = json.loads((eth / 'eth-summary.json').read_text())
data = dict(performance=[], fills=[], timings=read(base / 'busy-closes.csv')[::-1],
            study=read(base / 'meme-walk.csv'), entry=read(base / 'meme-entry-replay.csv')[::-1])
for row in read(base / 'meme-scanner-side-frame.csv'):
    data['performance'].append(dict(row, desk='Meme', n=row['closed'], wrPct=row['winPct']))
for row in read(eth / 'eth-scanner-side-frame.csv'):
    data['performance'].append(dict(row, desk='ETH'))
for row in read(base / 'meme-fills.csv'):
    if int(row['time']) >= int(sys.argv[2]):
        data['fills'].append(dict(row, desk='Meme', venue=row['symbol'], when=stamp(row['time']),
                                  clock=int(row['time'])))
for row in read(eth / 'verified-fills.csv'):
    epoch = round(datetime.datetime.fromisoformat(row['timestampUTC'].replace('Z','+00:00')).timestamp()*1000)
    data['fills'].append(dict(row, desk='ETH', venue='ETHUSD', when=stamp(epoch),
                              clock=epoch, margin=row['initialMargin']))
data['fills'].sort(key=lambda x: x['clock'], reverse=True)
data['memeCut'] = stamp(m['at'])
data['ethCut'] = stamp(datetime.datetime.fromisoformat(e['cutoffUTC'].replace('Z','+00:00')).timestamp()*1000)
data['memeStart'] = stamp(sys.argv[2])
data['ethStart'] = stamp(sys.argv[3])
data['lanes'] = stamp(sys.argv[4])
data['last'] = stamp(sys.argv[5])
assert len(data['performance']) == 40 + 2 * e['assignments'] + e['inactiveCells']
assert len(data['fills']) == m['postEntries'] + m['postExits'] + e['postFills']
page = Path(__file__).with_suffix('.html').read_text()
(base / 'Paper-review.html').write_text(page.replace('__DATA__', json.dumps(data, separators=(',',':')).replace('<',r'\u003c')))
