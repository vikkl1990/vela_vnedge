"""Stream a checksum-verified slice of ETH execution events to private offline storage."""
import gzip
import hashlib
import json
from pathlib import Path
import sys

def stream(root, start, end, out, candles=False):
    ordinal = None
    latest = 0
    for name in sorted(root.glob("segment-*.json")):
        stamp = int(name.name.split("-")[1])
        if stamp < start - 240_000 or stamp > end + 240_000:
            continue
        meta = json.loads(name.read_bytes())
        if ordinal is not None and meta["ordinal"] != ordinal + 1:
            raise ValueError("Missing or unordered segment " + name.name)
        ordinal = meta["ordinal"]
        data = name.with_suffix(".ndjson.gz").read_bytes()
        if hashlib.sha256(data).hexdigest() != meta["sha256"]:
            raise ValueError("Unverified segment " + name.name)
        for line in gzip.decompress(data).splitlines():
            if b'"symbol":"ETHUSD"' not in line:
                continue
            if candles:
                if b'"kind":"candle_closed"' in line and b'"source":"execution-candles"' in line:
                    out.write(line + b"\n")
                continue
            if b'"source":"maker-execution-depth"' in line or (
                    b'"source":"execution-feed"' in line and b'"kind":"quote"' in line):
                out.write(line + b"\n")
        latest = meta["to"]
        if latest > end + 10_000:
            break
    if latest < end:
        raise ValueError("No sealed tape through requested end")


if __name__ == "__main__":
    _, root, start, end, *extra = sys.argv
    if extra not in ([], ["--candles"]):
        raise ValueError("Expected root start end [--candles]")
    if sys.stdout.isatty():
        raise ValueError("Redirect into a private file")
    with gzip.GzipFile(fileobj=sys.stdout.buffer, mode="wb", compresslevel=1) as out:
        stream(Path(root), int(start), int(end), out, candles=bool(extra))
