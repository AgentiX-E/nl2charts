#!/usr/bin/env python3
"""Execution oracle for external SQLite benchmarks.

Why this file exists in a TypeScript repository: BIRD's official judge runs the
predicted and gold statements through Python's `sqlite3` and compares
`cursor.fetchall()` tuples. Re-implementing SQLite in JavaScript would introduce
a second dialect under test; the adapter in `packages/node` returns object rows,
which collapse duplicate output column names. So the benchmark executes through
the same driver the reference implementation uses, and the TypeScript side does
the judging.

Protocol: one JSON object per line on stdin, one per line on stdout.

  request : {"id": "...", "db": "superhero", "sql": "SELECT ..."}
  response: {"id": "...", "ok": true, "columns": [...], "rows": [[...]], "ms": 3, "us": 3141.6}
            {"id": "...", "ok": false, "error": "no such table: x", "ms": 1, "us": 812.4}

`ms` is rounded down to a whole millisecond because that is what a timeout budget needs. It is
also useless to an efficiency metric: most statements on this corpus finish inside one millisecond,
so `ms` reads 0 for both sides of a comparison and the ratio 0/0 is not a number. `us` carries the
same clock at microsecond resolution, so R-VES can be computed from the one place that already
measures execution.

Rows are arrays so that column order and duplicate rows survive. Bytes are
returned as {"$b64": "..."}; SQLite cannot return a dict cell, so the marker
cannot collide with a value.
"""

from __future__ import annotations

import base64
import json
import os
import sqlite3
import sys
import time

# A statement that executes this many SQLite VM instructions is aborted. BIRD's
# reference harness uses a 30 second wall clock; a step budget is deterministic and
# does not depend on how loaded the runner is — a wall-clock guard turned an
# identical re-run of the rewrite pricer into 0 broken against 1 broken on the same
# statements when the machine was busy (round 366), which is a reading about the
# load rather than about the statement.
STEP_BUDGET = 400_000_000
# SQLite calls a progress handler every this many VM instructions.
PROGRESS_INTERVAL = 100_000


class Timeout(Exception):
    pass


def wrap(value: object) -> object:
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"$b64": base64.b64encode(bytes(value)).decode("ascii")}
    return value


class Oracle:
    def __init__(self, root: str, budget: int = STEP_BUDGET) -> None:
        self.root = root
        self.budget = budget
        self.connections: dict[str, sqlite3.Connection] = {}
        # One shared counter: every connection's progress handler reads it, and each
        # statement resets it, so a second database cannot disable the guard installed
        # for the first. The counter is advanced by PROGRESS_INTERVAL on every handler
        # call, so the abort point is a number of VM instructions rather than a clock.
        self.steps = [0]

    def connect(self, db_id: str, path: str | None = None) -> sqlite3.Connection:
        # BIRD and Spider keep one file per database, `root/<id>/<id>.sqlite`. WikiSQL ships a single
        # file holding every table, so a request may name it: the layout is a property of the corpus,
        # and a second oracle for the second layout would be a second execution semantics.
        key = db_id if path is None else path
        if key not in self.connections:
            path = os.path.join(self.root, path) if path is not None else os.path.join(self.root, db_id, f"{db_id}.sqlite")
            if not os.path.exists(path):
                raise FileNotFoundError(f"database not found: {path}")
            connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            connection.set_progress_handler(self._guard(), PROGRESS_INTERVAL)
            self.connections[key] = connection
        return self.connections[key]

    def _guard(self):
        def handler() -> int:
            self.steps[0] += PROGRESS_INTERVAL
            return 1 if self.steps[0] >= self.budget else 0

        return handler

    def execute(self, db_id: str, sql: str, path: str | None = None) -> dict:
        started = time.monotonic()
        try:
            connection = self.connect(db_id, path)
            # The counter resets when the statement starts, not when the request was
            # read: requests queue behind each other in one process, and counting
            # queue time against a budget made later statements look like timeouts.
            # Measured on the first BIRD run, which failed 156 of 200 cases with
            # "interrupted" and reported 5.5% accuracy.
            self.steps[0] = 0
            cursor = connection.execute(sql)
            raw = cursor.fetchall()
            columns = [description[0] for description in cursor.description or []]
            return {
                "ok": True,
                "columns": columns,
                "rows": [[wrap(cell) for cell in row] for row in raw],
                "ms": int((time.monotonic() - started) * 1000),
                "us": round((time.monotonic() - started) * 1e6, 1),
            }
        except Exception as error:  # noqa: BLE001 - every failure is data here
            # SQLite names the failure (SQLITE_ERROR, SQLITE_MISUSE, SQLITE_RANGE …)
            # and Python 3.11 exposes that name. Without it the repair loop has to
            # guess a class from the message text, and a syntax error and a missing
            # column share the same one.
            return {
                "ok": False,
                "error": f"{type(error).__name__}: {error}",
                "errorName": getattr(error, "sqlite_errorname", None),
                "errorCode": getattr(error, "sqlite_errorcode", None),
                "ms": int((time.monotonic() - started) * 1000),
                "us": round((time.monotonic() - started) * 1e6, 1),
            }


def main() -> int:
    root = sys.argv[1] if len(sys.argv) > 1 else "eval/.cache/bird/databases"
    budget = int(os.environ.get("NL2C_ORACLE_STEP_BUDGET", str(STEP_BUDGET)))
    oracle = Oracle(root, budget)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = json.loads(line)
        if request.get("op") == "ping":
            print(json.dumps({"id": request.get("id", "ping"), "ok": True, "rows": [], "columns": []}), flush=True)
            continue
        result = oracle.execute(request["db"], request["sql"], request.get("path"))
        result["id"] = request["id"]
        print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
