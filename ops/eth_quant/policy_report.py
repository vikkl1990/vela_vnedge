"""Make a self-contained local dashboard from de-identified Paper CSV reports."""
import csv
import json
from pathlib import Path
import sys


def build(out):
    def read(name):
        with (out/name).open() as stream:
            return list(csv.DictReader(stream))

    variants = [json.loads((out/name).read_text()) for name in ('summary.json', 'runner/summary.json')]
    if variants[0]['digest'] != variants[1]['digest']:
        raise ValueError('Separate windows cannot be compared')
    entries = read('live-fills.csv') if (out/'live-fills.csv').exists() else []
    data = json.dumps(dict(variants=variants, live=entries), allow_nan=False).replace('<', r'\u003c')
    template = Path(__file__).with_name('policy.html').read_text()
    (out/'ETH-quant.html').write_text(template.replace('__PAPER_PAYLOAD__', data))


if __name__ == '__main__':
    build(Path(sys.argv[1]))
