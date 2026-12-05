"""Serve a completed experiment on loopback, including its historical observations."""

import argparse
import json
import sqlite3
from contextlib import closing
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .experiment import LAYERS, encode
from .morphology import analyze_stroke_structure


def observation(db, variant, day=None):
    if day:
        if variant != "A" or not db.execute("SELECT 1 FROM replay WHERE day=?", (day,)).fetchone():
            raise KeyError("历史观察日不在 A 组逐根回放范围内")
        layers = {key: {} for key in LAYERS}
        for (delta_text,) in db.execute(
            "SELECT delta FROM replay WHERE day<=? ORDER BY day", (day,)
        ):
            delta = json.loads(delta_text)
            for name, change in delta.items():
                for key in change["remove"]:
                    layers[name].pop(key)
                layers[name].update((row["id"], row) for row in change["put"])
        result = {
            name: sorted(rows.values(), key=lambda r: (r.get("start", ""), r["id"]))
            for name, rows in layers.items()
        }
        result.update(
            json.loads(db.execute("SELECT meta FROM replay WHERE day=?", (day,)).fetchone()[0])
        )
        result["changes"] = {
            name: {
                "put": len(c["put"]),
                "remove": len(c["remove"]),
                "stable_confirmed": c["stable_confirmed"],
                "changed_confirmed": len(c["changed_confirmed"]),
            }
            for name, c in delta.items()
        }
    else:
        row = db.execute("SELECT json FROM variants WHERE name=?", (variant,)).fetchone()
        if not row:
            raise KeyError("实验组无可用结果")
        result = json.loads(row[0])
    report = json.loads(db.execute("SELECT json FROM manifest").fetchone()[0])
    # These archives specify the confirmed-stroke and chain-boundary contract.
    # Derive from this T0/T1 only, so old snapshots can be opened read-only.
    if report["geometry_version"].startswith("chan-l0-strict/"):
        result["stroke_structure"] = analyze_stroke_structure(
            result["strokes"], active_chain_start=result.get("active_chain_start")
        )
    start = report["experiments"][variant]["actual_start"]
    result["bars"] = [
        json.loads(r[0])
        for r in db.execute(
            "SELECT json FROM bars WHERE day BETWEEN ? AND ? ORDER BY day",
            (start, day or report["t1_bar"]),
        )
    ]
    return result


def handler(path):
    class Reader(BaseHTTPRequestHandler):
        def do_GET(self):
            request = urlsplit(self.path)
            with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                if request.path == "/":
                    body = files(__package__).joinpath("viewer.html").read_bytes()
                    mime = "text/html"
                elif request.path == "/api/experiment":
                    report = json.loads(db.execute("SELECT json FROM manifest").fetchone()[0])
                    report["days"] = [
                        r[0] for r in db.execute("SELECT day FROM replay ORDER BY day")
                    ]
                    body, mime = encode(report).encode(), "application/json"
                elif request.path == "/api/observation":
                    params = parse_qs(request.query)
                    try:
                        data = observation(
                            db, params.get("variant", ["A"])[0], params.get("day", [None])[0]
                        )
                    except KeyError as exc:
                        body = str(exc).encode()
                        self.send_response(HTTPStatus.NOT_FOUND)
                        self.send_header("Content-Type", "text/plain; charset=utf-8")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    body, mime = encode(data).encode(), "application/json"
                else:
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Reader


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if not args.database.is_file():
        parser.error("experiment database does not exist")
    with ThreadingHTTPServer(("127.0.0.1", args.port), handler(args.database)) as server:
        print(f"http://127.0.0.1:{server.server_port}/", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
