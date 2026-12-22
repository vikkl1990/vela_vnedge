"""Generate a private, self-contained ETH Paper research dashboard."""
from pathlib import Path
from statistics import fmean
import csv
import json
import sys


def report(directory):
    def rows(name):
        with (directory / (name + '.csv')).open() as f:
            return list(csv.DictReader(f))

    accounts = rows('by-scanner')
    regimes = rows('by-regime')
    scores = rows('walk-forward')
    about = json.loads((directory / 'study.json').read_text())
    data = {}
    prices = rows('forecast-costs')
    priced = {}
    for group in ['all', 'high-volatility', 'sideways', 'trend']:
        cases = [r for r in prices if r['selected'] == 'true' and (group == 'all' or r['regime'] == group)]
        costs = [[float(r['net']) for r in cases if r['stress'] == flag and r['reason'] == 'priced']
                 for flag in ('false','true')]
        priced[group] = [len(costs[0]), sum(x > 0 for x in costs[0]),
                         fmean(costs[0]) if costs[0] else None, len(costs[1]),
                         fmean(costs[1]) if costs[1] else None]
        sample = [r for r in scores if r['regime'] == group]
        n = sum(int(r['scored']) for r in sample)
        data[group] = [n, *[sum(float(r[field]) * int(r['scored']) for r in sample) / n
                            for field in ['accuracy', 'upRate', 'brier']],
                       sum(int(r['positiveEV']) for r in sample)]

    def pick(start, end, rule):
        return {(r['scanner'], r['tf']): r for r in accounts if int(r['start']) == start and
                int(r['end']) == end and r['rule'] == rule and r['stress'] == 'false' and
                r['horizon'] in ('actual', 'frame')}

    start, split, end = [about[k] for k in ('start','split','end')]
    actual, earlier, model = pick(start, end, 'actual'), pick(start, split, 'actual'), pick(start, split, 'demand')
    assert len(actual) == len(earlier) == len(model) == about['assigned'] + 6
    with (directory / 'scanner-timeframes.csv').open('w', newline='') as dest:
        columns = ['closed', 'wins', 'wr', 'net', 'fees', 'longRefusals']
        w = csv.writer(dest)
        w.writerow(['scanner', 'tf'] + [phase + '_' + k for phase in ('actualFull', 'earlyActual', 'earlyDemand')
                                       for k in columns] + ['earlyExtraLongs', 'earlyExtraWins', 'earlyExtraNet'])
        for k in actual:
            w.writerow([*k] + [group[k][field] for group in [actual, earlier, model] for field in columns]
                       + [model[k][field] for field in ('extraLongs', 'extraWins', 'extraNet')])

    columns = 'rule stress horizon scanner tf regime complete closed wins wr net fees extraLongs extraWins extraNet markedDelta longRefusals'.split()
    windows = {(start,end): 'Full period', (start,split): 'First period', (split,end): 'Later period'}
    packed = [[label, *[r[c] for c in columns]] for r in accounts + regimes
              if (label := windows.get((int(r['start']), int(r['end']))))]
    payload = json.dumps(dict(columns=['phase', *columns], rows=packed, forecast=data, costs=priced, study=about),
                         separators=(',', ':')).replace('<', r'\u003c')
    markup = Path(__file__).with_name('dashboard.html').read_text()
    (directory / 'ETH-Paper.html').write_text(markup.replace('/*PAYLOAD*/null', payload))


if __name__ == '__main__':
    report(Path(sys.argv[1]))
