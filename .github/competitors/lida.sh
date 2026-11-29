#!/usr/bin/env bash
# LIDA, at its pin, on our Text2Vis questions, against our endpoint.
#
# LIDA is model-agnostic through llmx, so there is no source patch: its OpenAI provider reads
# OPENAI_API_KEY and the OpenAI SDK reads OPENAI_BASE_URL, and the model name is passed through
# TextGenerationConfig. The Summarizer, goal-driven VizGenerator, scaffold templates and executor
# are all theirs; only the model coordinate is ours, and that is the point of the comparison.
#
# The workflow checks out the pin into .competitor and installs their dependencies. This script
# runs their manager over our Text2Vis rows, renders matplotlib PNGs into the layout our judge
# reads, and writes a render artifact. The judge itself is run by the workflow with our own
# instrument, so both arms are graded by the same ruler.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CSV="${HERE}/eval/.cache/text2vis/Text2Vis.csv"
PNG_DIR="${HERE}/eval/.cache/text2vis/png-lida"
ARTIFACT="${HERE}/eval/out/text2vis-render-lida.json"
LIMIT="${TEXT2VIS_LIMIT:-50}"

test -s "${CSV}" || {
  echo "Text2Vis.csv is not cached; dispatch the fetch first" >&2
  exit 1
}

# Coordinates come from the dispatch as environment variables, never as literals in this file
# (the secret guard rejects a key shaped like a value; an env reference is correct). Refuse an
# empty key rather than let LIDA run with one and silently grade nothing.
: "${LLM_MODEL:?LLM_MODEL must be set by the dispatch}"
: "${OPENAI_BASE_URL:?OPENAI_BASE_URL must be set by the dispatch}"
: "${OPENAI_API_KEY:?OPENAI_API_KEY must be set by the dispatch}"
export LLM_MODEL OPENAI_BASE_URL OPENAI_API_KEY

cd "${HERE}/.competitor"
rm -rf "${PNG_DIR}"
mkdir -p "${PNG_DIR}"

python3 -u "${HERE}/.github/competitors/lida-generate.py" \
  --csv "${CSV}" \
  --limit "${LIMIT}" \
  --png-dir "${PNG_DIR}" \
  --artifact "${ARTIFACT}"

test -s "${ARTIFACT}" || {
  echo "LIDA wrote no render artifact" >&2
  exit 1
}
echo "LIDA artifact: ${ARTIFACT}; figures: ${PNG_DIR}"
