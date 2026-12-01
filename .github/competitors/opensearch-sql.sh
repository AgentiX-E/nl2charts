#!/usr/bin/env bash
# OpenSearch-SQL, at its pin, on our subset, against our endpoint.
#
# OpenSearch-SQL is not shaped like MAC-SQL or CHESS. It reads its own tree:
#   Bird/data_preprocess/dev.json   the questions, each with `question`, `evidence`, `db_id`
#   Bird/data_preprocess/tables.json the table manifest
#   Bird/fewshot/questions.json     DAIL-SQL few-shots, keyed by question id (shipped in the repo)
#   Bird/emb/*.pkl.gz               BGE value embeddings, built once per database
# and it numbers its answers by question id, which is why the pin declares `question-id`.
#
# The workflow hands us `eval/out/competitors/${COMPETITOR}-subset.json` — the same questions our
# arm answers. The first thing this runner does is translate that file into the shape above. It
# never falls back to the repo's own dev.json: a stale, full-split file would score questions we
# did not pair on and make the comparison meaningless. Rebuilding from the subset every time is
# the whole point of the `data_preprocess/dev.json` step below.
#
# The adapter patch moves the endpoint, key and model name to the environment; this script only
# rewrites the engine name in run_main.sh to the same model coordinate. The eight pipeline nodes,
# the self-taught CoT few-shots, the SQL-Like language, the three alignments, the 21 candidates,
# the BGE retrieval and the result-set vote are all theirs, untouched. The BGE embedding is part
# of their method, not a model coordinate: it is built here with their `make_emb.py` and their
# pinned `bge` model, and is exactly what the published pipeline uses.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SUBSET="${HERE}/eval/out/competitors/${COMPETITOR}-subset.json"
OUT="${HERE}/eval/out/competitors/predictions.json"

# The three coordinates the comparison holds fixed. The workflow supplies all of them as
# environment variables (never literals in this file — the secret guard rejects a key shaped
# like a value, and an env reference is the correct way to pass a credential). Refuse to run
# without them rather than fall back to a different model or an empty key.
: "${LLM_MODEL:?LLM_MODEL must be set by the dispatch}"
: "${OPENAI_BASE_URL:?OPENAI_BASE_URL must be set by the dispatch}"
: "${OPENAI_API_KEY:?OPENAI_API_KEY must be set by the dispatch}"
export LLM_MODEL OPENAI_BASE_URL OPENAI_API_KEY

# The databases are the split's, by the layout `eval/bird/fetch.mjs` extracts. OpenSearch-SQL's
# DatabaseManager looks under `<root>/dev/dev_databases/<db>/<db>.sqlite`, so the root is the split
# directory, not the database directory.
case "${BIRD_SPLIT:-minidev}" in
  minidev) SPLIT_ROOT="${HERE}/eval/.cache/bird/minidev/MINIDEV" ;;
  dev) SPLIT_ROOT="${HERE}/eval/.cache/bird/dev/dev_20240627" ;;
  *)
    echo "unknown BIRD_SPLIT '${BIRD_SPLIT}': the adapter knows minidev and dev" >&2
    exit 1
    ;;
esac

cd "${HERE}/.competitor"
mkdir -p Bird/data_preprocess Bird/emb

# Translate our subset into their dev.json. Their `json_preprocess` sets `raw_question` from
# `question` and leaves `evidence` as a separate field that candidate_generate passes to the
# prompt; reproducing that exactly is what makes this their pipeline rather than ours.
python3 - "${SUBSET}" <<'PY'
import json, sys
subset = json.load(open(sys.argv[1]))
rows = []
for q in subset:
    row = dict(q)
    row["raw_question"] = q["question"]
    rows.append(row)
with open("Bird/data_preprocess/dev.json", "w") as f:
    json.dump(rows, f, indent=4, ensure_ascii=False)
print(f"dev.json: {len(rows)} questions")
PY

# The table manifest is the split's own `dev_tables.json`, filtered to the databases the subset
# actually names so the pipeline cannot see a table belonging to a database it was not asked about.
# This was the root cause of run 46475719032: an earlier inline step read `Bird/dev/dev_tables.json`
# (a path that does not exist in the checkout), fell back to `[]`, and all 346 `generate_db_schema`
# nodes died with `KeyError: ['column_names', 'table_names'] not found in axis`. The standalone
# preparer reads the split cache, refuses an empty manifest, and fails before the BGE index is
# built rather than an hour into the run.
python3 "${HERE}/.github/competitors/opensearch-tables.py" \
  "${SUBSET}" "${SPLIT_ROOT}/dev_tables.json" "Bird/data_preprocess/tables.json"

# Their few-shots ship in the tree (Bird/fewshot/questions.json, keyed by question id). Refuse to
# run without them rather than generate a different few-shot population with another model.
test -s Bird/fewshot/questions.json || {
  echo "the pinned tree has no Bird/fewshot/questions.json; the pipeline would run with no few-shots" >&2
  exit 1
}

# Fail fast on the adapter before the 55-minute BGE index. Four dispatches (46274770789,
# 46458968758, 46475719032, 46520505751) each spent that index only to die in the pipeline because
# `model_chose` returned None / the endpoint path or Bearer key was wrong / batched n was unsupported.
# Three tiny real calls here pin routing, endpoint, credentials and the n fan-out; a regression now
# fails in seconds with a named stage instead of an hour in and 346 dead nodes.
python3 "${HERE}/.github/competitors/opensearch-preflight.py"

# Value embeddings are a BGE index over the subset's databases — part of their method, built with
# their own script. The pin carries no model weights (only the `bge/` placeholder path), so fetch
# the model this pipeline publishes with and pin it by name; a different encoder would be a
# different retrieval method, not a coordinate.
BGE_MODEL="${BGE_MODEL:-BAAI/bge-base-en-v1.5}"
python3 -c "from sentence_transformers import SentenceTransformer; SentenceTransformer('${BGE_MODEL}')"
mkdir -p bge Bird/dev
cp -r "${SPLIT_ROOT}/dev_databases" Bird/dev/dev_databases
python3 -u src/database_process/make_emb.py \
  --db_root_directory Bird \
  --dev_database dev/dev_databases \
  --bert_model "${BGE_MODEL}"

# The model name and encoder path are coordinates: the runner writes them into their engine slot
# and their pipeline_setup, and the adapter patch reads the same environment for the endpoint and
# key. No pipeline node, prompt or sampling count is edited.
sed -i "s/engine1='gpt-4o-0513'/engine1='${LLM_MODEL}'/" run/run_main.sh
sed -i "s|\"your_bert_model_path\"|\"${BGE_MODEL}\"|g; s|\"your_bert_model_path:e.g. /opensearch-sql/bge\"|\"${BGE_MODEL}\"|g" run/run_main.sh
grep -c "engine1='${LLM_MODEL}'" run/run_main.sh >/dev/null || {
  echo "the engine substitution did not land: their run_main.sh still names gpt-4o-0513" >&2
  exit 1
}

# Their entrypoint reads --start/--end as a half-open row range over data_preprocess/dev.json.
# Both pipelines answer the whole subset, so the range is the subset's length.
N="$(python3 -c "import json; print(len(json.load(open('Bird/data_preprocess/dev.json'))))")"
# The pin declares `end=1  #结束行`, not a bare `end=1`: a `$`-anchored pattern matches nothing and
# the pipeline answers one question while the paired arm answers all N (run 46274770789). Keep the
# whitespace-or-end capture so the trailing comment survives the rewrite.
sed -i -E "s/^end=1([[:space:]]|$)/end=${N}\1/" run/run_main.sh
grep -cE "^end=${N}([[:space:]]|$)" run/run_main.sh >/dev/null || {
  echo "the end substitution did not land: the pipeline would run a single question" >&2
  exit 1
}

bash run/run_main.sh

# generate_sql_files writes one file per node: `-<node>.json`, keyed by question id, into the
# newest results/dev/<pipeline>/<db>/<timestamp> directory. The vote is the final answer their
# pipeline publishes; read that one, and refuse to score anything else.
# `--no-run-if-empty` matters: without it, `xargs ls -t` runs `ls -t` with no arguments when find
# returns nothing, which lists the current directory and lets `head -1` return `results` (a directory
# name). That turned an empty vote set into `IsADirectoryError: 'results'` on run 46475719032 and
# masked the real failure (346 nodes had already died upstream). With the guard, an empty find yields
# an empty VOTE and the explicit check below reports the true cause.
VOTE="$(find results -name '-vote.json' -print0 | xargs -0 --no-run-if-empty ls -t 2>/dev/null | head -1)"
if [[ -z "${VOTE}" ]]; then
  echo "OpenSearch-SQL wrote no -vote.json under results, so the run produced no statements" >&2
  exit 1
fi
python3 - "${VOTE}" "${OUT}" "${SUBSET}" <<'PY'
import json, sys
vote = json.load(open(sys.argv[1]))
subset = json.load(open(sys.argv[3]))
ids = {q["question_id"] for q in subset}
rows = []
for key, value in vote.items():
    qid = int(key)
    if qid not in ids:
        continue
    sql = value if isinstance(value, str) else (value[0] if isinstance(value, list) and value else "")
    rows.append({"question_id": qid, "statement": sql})
# The scorer pairs by question id; write in subset order so a reader can always resolve a row.
rows.sort(key=lambda r: r["question_id"])
with open(sys.argv[2], "w") as f:
    json.dump(rows, f, indent=2, ensure_ascii=False)
print(f"predictions: {sys.argv[2]} ({len(rows)} voted statements)")
PY
