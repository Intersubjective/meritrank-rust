#!/usr/bin/env python3
"""Build a single-file local MeritRank viewer."""
import argparse
import base64
import csv
import json
from itertools import groupby
from pathlib import Path
import subprocess
import tempfile


EXPLORER = Path(__file__).resolve().parent
REPO = EXPLORER.parent


def write_varint(data, value):
    while value >= 128:
        data.append((value & 127) | 128)
        value >>= 7
    data.append(value)


def encode_pairs(ordered):
    """Emit source delta, group size, and successive target deltas for each source."""
    data = bytearray()
    last_source = 0
    for source, group in groupby(ordered, key=lambda pair: pair[0]):
        targets = [target for _, target in group]
        write_varint(data, source - last_source)
        write_varint(data, len(targets))
        last_target = source
        for target in targets:
            write_varint(data, target - last_target)
            last_target = target
        last_source = source
    return data


def pack_pairs(path):
    pairs = set()
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        if reader.fieldnames != ["node_id_a", "node_id_b"]:
            raise ValueError("Expected node_id_a,node_id_b CSV columns")
        for row in reader:
            try:
                a, b = sorted((int(row["node_id_a"]), int(row["node_id_b"])))
                if not 0 <= a < b <= 0xFFFFFFFF or None in row:
                    raise ValueError()
            except (TypeError, ValueError):
                raise ValueError(f"Invalid account pair on line {reader.line_num}") from None
            pairs.add((a, b))
    if not pairs:
        raise ValueError("The CSV must contain at least one pair")
    ordered = sorted(pairs)
    demo = (1, 11992) if (1, 11992) in pairs else ordered[0]
    return encode_pairs(ordered), len(ordered), ordered[0][0], demo


def build(dataset, output):
    pairs, pair_count, default_ego, (demo_ego, gateway) = pack_pairs(dataset)
    defaults = {"alpha": 0.3, "walks": 10_000}
    target = REPO / "target"
    subprocess.run(
        ["cargo", "build", "--locked", "--release", "-p", "meritrank_explorer",
         "--target", "wasm32-unknown-unknown", "--target-dir", target],
        cwd=REPO, check=True,
    )
    web = EXPLORER / "web"
    with tempfile.TemporaryDirectory() as work:
        subprocess.run(
            ["wasm-bindgen", "--target", "no-modules", "--no-typescript",
             "--out-dir", work, target / "wasm32-unknown-unknown/release/meritrank_explorer.wasm"],
            check=True,
        )
        generated = Path(work)
        worker = "\n".join(
            path.read_text(encoding="utf-8")
            for path in (generated / "meritrank_explorer.js", web / "dataset.js", web / "experiment-worker.js", web / "worker.js")
        )
        payload = {
            "worker": worker,
            "demo": {"ego": demo_ego, "gateway": gateway},
            "defaults": defaults,
            "wasm": base64.b64encode((generated / "meritrank_explorer_bg.wasm").read_bytes()).decode(),
            "pairs": base64.b64encode(pairs).decode(),
            "pairCount": pair_count,
        }
    state = {"ego": default_ego, **defaults, "limit": 60, "view": "experiment"}
    substitutions = {
        "STYLE": (web / "style.css").read_text(encoding="utf-8"),
        "PAYLOAD": json.dumps(payload, separators=(",", ":")).replace("<", "\\u003c"),
        "STATE": json.dumps(state, separators=(",", ":")),
        "APP": '"use strict";\n\n' + "\n".join(
            (web / name).read_text(encoding="utf-8") for name in ("visuals.js", "point-motion.js", "reciprocity.js", "experiment.js", "node-menu.js", "app.js")
        ),
    }
    html = (web / "index.html").read_text(encoding="utf-8")
    for key, value in substitutions.items():
        html = html.replace(f"<!-- {key} -->", value, 1)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(html, encoding="utf-8")
    print(f"{output.resolve()} ({pair_count:,} mutual pairs)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--csv", type=Path, default=REPO / "mutuals.csv")
    parser.add_argument("--output", type=Path, default=REPO / "target/explorer/index.html")
    args = parser.parse_args()
    build(args.csv, args.output)
