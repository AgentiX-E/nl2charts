#!/usr/bin/env python3
"""Fail fast on the OpenSearch-SQL LLM adapter before spending an hour on the BGE index.

Runs 46274770789, 46458968758, 46475719032 and 46520505751 all built the BGE value index first
and only then discovered the adapter was broken -- the last one logged 346x
`AttributeError: 'NoneType' object has no attribute 'get_ans'`. Each failure cost a 55-minute index
build and a full dispatch slot. This preflight exercises the exact patched request path with three
tiny real calls to the configured endpoint:

  1. model_chose on the quote-wrapped engine string run_main.sh actually passes -> not None;
  2. get_ans(n=1, single=True) -> a non-empty string, so the endpoint path, Bearer key and model
     coordinate are all accepted by the provider;
  3. get_ans(n=2, single=False) -> two choices, so candidate_generate's 21-way fan-out contract
     holds (scaled down to two calls here to keep the preflight cheap).

A failure raises with a message naming the stage. Nothing is cached, nothing is written; on success
the runner proceeds to the BGE index knowing the pipeline will address the model correctly.
"""
import os
import sys

# The pinned checkout is the working directory; its `src` is the import root for llm.model.
sys.path.insert(0, os.path.join(os.getcwd(), "src"))


def main() -> int:
    try:
        from llm.model import model_chose
    except Exception as exc:  # noqa: BLE001 - report the real import error, never mask it
        print(f"opensearch-preflight: import of patched llm.model failed: {exc}", file=sys.stderr)
        return 1

    # run_main.sh writes `"engine": "'${engine1}'"`, so the engine arrives quote-wrapped.
    engine = "'" + os.environ.get("LLM_MODEL", "deepseek-chat") + "'"
    try:
        model = model_chose("opensearch-preflight", engine)
    except Exception as exc:  # noqa: BLE001
        print(f"opensearch-preflight: model_chose({engine!r}) raised: {exc}", file=sys.stderr)
        return 1
    if model is None:
        print(
            f"opensearch-preflight: model_chose({engine!r}) returned None -- "
            "every pipeline node would die with AttributeError; check the adapter patch",
            file=sys.stderr,
        )
        return 1

    try:
        single = model.get_ans("Reply with the single word: ok", temperature=0.0, n=1, single=True)
    except Exception as exc:  # noqa: BLE001
        print(f"opensearch-preflight: single-choice call failed: {exc}", file=sys.stderr)
        return 1
    if not isinstance(single, str) or not single.strip():
        print(
            f"opensearch-preflight: single-choice call returned {single!r}, not a non-empty string "
            "-- check OPENAI_BASE_URL (needs /chat/completions), OPENAI_API_KEY (needs Bearer) "
            "and LLM_MODEL",
            file=sys.stderr,
        )
        return 1

    try:
        many = model.get_ans("Reply with the single word: ok", temperature=0.0, n=2, single=False)
    except Exception as exc:  # noqa: BLE001
        print(f"opensearch-preflight: two-choice fan-out failed: {exc}", file=sys.stderr)
        return 1
    if not isinstance(many, list) or len(many) != 2:
        print(
            f"opensearch-preflight: two-choice fan-out returned {len(many) if isinstance(many, list) else type(many)}, "
            "not 2 -- the 21-candidate vote would collapse",
            file=sys.stderr,
        )
        return 1

    print("opensearch-preflight: model routing, endpoint, Bearer key and n fan-out OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
