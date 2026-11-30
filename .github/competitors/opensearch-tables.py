#!/usr/bin/env python3
"""Build OpenSearch-SQL's table manifest from the split's own schema.

The competitor's `generate_db_schema` node reads `Bird/data_preprocess/tables.json` through pandas
and indexes the `column_names` and `table_names` columns. An empty `[]` there makes every question
die before a single candidate SQL is produced, which is what happened on run 46475719032: the
runner read a path that does not exist in the checkout and silently wrote `[]`, so 346 questions
raised `KeyError: "['column_names', 'table_names'] not found in axis"`, cascading into 346 missing
`db_col_dic` / `vote` nodes and an empty predictions file.

The schema the pipeline needs is already in the split cache (`<SPLIT_ROOT>/dev_tables.json`). This
preparer narrows it to the databases the shared subset actually names, so the competitor cannot see
a table from a database it was not asked about, and refuses to emit an empty manifest: a missing
manifest or a subset/manifest mismatch is a hard error, not an empty file that wastes an hour of
BGE indexing before the failure surfaces.
"""
import json
import sys
from pathlib import Path


def build(subset_path: str, manifest_path: str, out_path: str) -> int:
    subset = json.loads(Path(subset_path).read_text(encoding="utf-8"))
    dbs = {row["db_id"] for row in subset}

    manifest = Path(manifest_path)
    if not manifest.exists():
        print(f"opensearch-tables: manifest not found: {manifest}", file=sys.stderr)
        return 1

    tables = json.loads(manifest.read_text(encoding="utf-8"))
    if not isinstance(tables, list) or not tables:
        print(f"opensearch-tables: manifest is empty: {manifest}", file=sys.stderr)
        return 1

    selected = [table for table in tables if table.get("db_id") in dbs]
    if not selected:
        print(
            "opensearch-tables: no subset database found in the manifest; "
            f"subset={sorted(dbs)}",
            file=sys.stderr,
        )
        return 1

    for table in selected:
        for column in ("column_names", "table_names"):
            if column not in table:
                print(
                    f"opensearch-tables: manifest row '{table.get('db_id')}' "
                    f"lacks required column '{column}'",
                    file=sys.stderr,
                )
                return 1

    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(selected, indent=4, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"opensearch-tables: wrote {len(selected)} databases to {out}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4:
        print(
            "usage: opensearch-tables.py <subset.json> <dev_tables.json> <out tables.json>",
            file=sys.stderr,
        )
        sys.exit(2)
    sys.exit(build(sys.argv[1], sys.argv[2], sys.argv[3]))
