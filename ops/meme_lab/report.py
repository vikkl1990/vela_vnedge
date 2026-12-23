"""Render a standalone, offline interactive file using aggregate outputs only."""

import csv
import json
import sys
from pathlib import Path


def render(folder):
    def read(name):
        with (folder / name).open() as f:
            return list(csv.DictReader(f))

    data = {
        "study": json.loads((folder / "study.json").read_text()),
        "cells": read("cohorts.csv"),
        "exclusions": read("exclusions.csv"),
        "paper": json.loads((folder / "paper.json").read_text()),
    }
    for r in data["study"]:
        cells = [
            x
            for x in data["cells"]
            if x["dataset"] == r["dataset"]
            and x["scenario"] == r["scenario"]
            and int(x["fold"]) == r["fold"]
        ]
        if (
            len(cells) != 40
            or sum(int(x["closed"]) for x in cells) != r["baseline"]["closed"]
            or sum(int(x["quant_closed"]) for x in cells) != r["candidate"]["closed"]
        ):
            raise ValueError("Inconsistent fold counts")
    if (
        sum(x["closed"] for x in data["paper"]["rows"])
        != data["paper"]["summary"]["closed"]
    ):
        raise ValueError("Inconsistent Paper counts")
    payload = json.dumps(data, allow_nan=False, separators=(",", ":")).replace(
        "<", r"\u003c"
    )
    html = Path(__file__).with_suffix(".html").read_text()
    (folder / "Meme-Quant.html").write_text(html.replace("__PAYLOAD__", payload))


if __name__ == "__main__":
    render(Path(sys.argv[1]))
