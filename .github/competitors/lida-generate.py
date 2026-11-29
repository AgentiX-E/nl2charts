"""Generate Text2Vis figures with LIDA, at its pin, on our DeepSeek endpoint.

LIDA is model-agnostic through llmx. Its OpenAI provider reads OPENAI_API_KEY from the
environment and the OpenAI SDK reads OPENAI_BASE_URL; the model name is passed through
TextGenerationConfig. So pointing LIDA at DeepSeek needs no source patch — only these
variables and a config — and everything that makes LIDA LIDA (the Summarizer, the goal-
driven VizGenerator, the scaffold templates, the executor) is left untouched.

For each Text2Vis row we give LIDA the independent `Table Data` as a dataframe and the
`Question` as the visualization goal, ask it for matplotlib code (the scaffold supports
matplotlib directly), execute that code to a PNG, and write a render artifact in the same
shape our own renderer writes, so the same judge grades both arms.

The output is deliberately NOT scored here: scorer input is written, then the workflow
calls our own judge, which is the instrument every number in this repository uses.
"""

import argparse
import csv
import io
import json
import os
import sys
import traceback
from pathlib import Path

import pandas as pd
from llmx import TextGenerationConfig
from lida.components.manager import Manager


CHART_TYPE_TO_MARK = {
    "bar": "bar",
    "line": "line",
    "scatter": "scatter",
    "pie": "pie",
    "box": "boxplot",
    "histogram": "histogram",
    "heatmap": "heatmap",
}


def mark_for(chart_type: str) -> str:
    key = chart_type.strip().lower()
    for name, mark in CHART_TYPE_TO_MARK.items():
        if name in key:
            return mark
    return "bar"


def parse_table(raw: str) -> pd.DataFrame:
    """Text2Vis `Table Data` is a CSV (sometimes comma-in-quoted). Fall back to wide parsing."""
    try:
        return pd.read_csv(io.StringIO(raw))
    except Exception:
        # Some rows carry a markdown-ish header; split on the first line as column names.
        lines = [line for line in raw.splitlines() if line.strip()]
        header = [c.strip() for c in lines[0].split(",")]
        rows = [[c.strip() for c in line.split(",")] for line in lines[1:]]
        width = len(header)
        return pd.DataFrame([r[:width] for r in rows], columns=header)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", required=True)
    ap.add_argument("--limit", type=int, required=True)
    ap.add_argument("--png-dir", required=True)
    ap.add_argument("--artifact", required=True)
    args = ap.parse_args()

    model = os.environ["LLM_MODEL"]
    config = TextGenerationConfig(n=1, temperature=0, model=model)
    manager = Manager()

    png_dir = Path(args.png_dir)
    png_dir.mkdir(parents=True, exist_ok=True)

    with open(args.csv, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))[: args.limit]

    jobs = []
    failures = []
    for idx, row in enumerate(rows):
        question = row["Question"].strip()
        raw_table = row.get("Table Data", "")
        try:
            df = parse_table(raw_table)
            # LIDA's own sequence: Summarizer builds the data summary, then VizGenerator writes
            # code from a Goal and the ChartExecutor runs it. `visualize` returns executed Chart
            # objects (with a base64 PNG raster), not code strings — executing the code again
            # here would run the program twice and grade a figure LIDA never produced.
            summary = manager.summarize(data=df, textgen_config=config)
            # Keep LIDA's Goal Explorer in the pipeline: its goal carries the visualization type
            # and rationale the scaffold uses to pick a template. Only the *question* is replaced
            # with the corpus's own ask, so LIDA answers exactly what our arm was asked.
            goal = manager.goals(summary=summary, n=1, textgen_config=config)[0]
            goal.question = question
            charts = manager.visualize(
                summary=summary, goal=goal, library="matplotlib",
                textgen_config=config,
            )
            chart = charts[0] if isinstance(charts, list) else charts
            if not getattr(chart, "status", False):
                raise RuntimeError(f"LIDA execution failed: {getattr(chart, 'error', None)}")
            out = png_dir / f"{idx}.png"
            # savefig writes chart.raster, the PNG the executor actually rendered. Refuse a chart
            # with no raster rather than grade an empty file.
            chart.savefig(str(out))
            if not (out.exists() and out.stat().st_size > 0):
                raise RuntimeError("LIDA produced a chart with no PNG raster")
            jobs.append({
                "id": str(idx),
                "mark": mark_for(row.get("Chart Type", "")),
                "code": getattr(chart, "code", ""),
            })
        except Exception:
            failures.append({"id": str(idx), "error": traceback.format_exc()[-500:]})
            # The judge accounts for every row: a failed figure is a skip, not a silent drop.
            continue

    artifact = {
        "scored": len(jobs),
        "charts": len(jobs),
        "rendered": len(jobs),
        "failed": len(failures),
        "refused": 0,
        "declined": 0,
        "byMark": [],
        "refusalCodes": {},
        "failures": failures,
        "latency": {},
        "bytes": {},
    }
    # The render artifact is the judge's input. On a fresh runner eval/out/ does not exist, so
    # writing before creating the parent loses every figure to a FileNotFoundError at the last
    # step (run 46272716486). Create it here, next to the write, not in the workflow.
    Path(args.artifact).parent.mkdir(parents=True, exist_ok=True)
    Path(args.artifact).write_text(json.dumps(artifact, indent=2), encoding="utf-8")
    print(f"LIDA: {len(jobs)} figures, {len(failures)} failures -> {args.artifact}")


if __name__ == "__main__":
    main()
