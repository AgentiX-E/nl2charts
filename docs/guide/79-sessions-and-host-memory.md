# Sessions over MCP and the CLI, and optional host memory

A follow-up question ("same question", "and by region", "just the paid orders") is
answered against the last resolved turn, not against the whole transcript. This guide
shows the product surfaces that expose sessions, the prompt rule that makes them safe,
and the two optional host-memory ports (dialogue context and recall) that a host can
wire without the product depending on any memory library.

## 1. What a session is

A session is a **fold over resolved turns** held in a `ConversationStore` (from
`@agentix-e/nl2charts-core/conversation`). A turn records the question, the standalone
question that was actually answered, the resolved request (SQL, a semantic `MetricQuery`
with its model digest, or a graph statement), the outcome and the schema digest the turn
was asked over. Rows are never stored.

Follow-ups resolve in two ways that share one output:

- a deterministic edit (zero model calls) on the previous semantic `MetricQuery`, or a
  repeated-question phrase resolved to the previous standalone question;
- a bounded **dialogue card** passed to the model — never the raw transcript.

Two refusals keep a session honest: `SESSION_SCOPE_CHANGED` when the schema or model
scope differs from the last turn, and `UNRESOLVED_FOLLOWUP` when a dependent utterance
has no resolution. Both are returned with their detail code (`error.data.code` over MCP,
`[CODE]` on the CLI's stderr), inside the existing closed error set.

## 2. MCP: `sessionId` and the `conversation` option

Every session-aware tool accepts an optional `sessionId` (string, min length 1):

| Tool | What the session does |
| --- | --- |
| `ask_question` | Resolves a follow-up (edit / rewrite / standalone) and appends the turn |
| `ask_sparql`, `ask_cypher` | Passes the bounded card to the graph asker on a rewrite; appends the turn |
| `query_metric` | Appends the semantic turn (query, model digest, outcome) and returns `turnIndex` |

A server enables sessions by supplying a store in its options:

```ts
import { createMemoryConversationStore } from '@agentix-e/nl2charts-core/conversation';
import { createMcpServer } from '@agentix-e/nl2charts-mcp';

const server = createMcpServer({
  runner,
  ask: { provider, schema },
  graph: { ports },
  conversation: { store: createMemoryConversationStore(), depth: 4, maxChars: 1200 },
});
```

`conversation` is one value for every tool, so a session's turns are one fold regardless
of which tool produced them. Optional `resolver`, `depth` (default 4) and `maxChars`
(default 1200) shape the rewrite path.

**Without `conversation`, a `sessionId` is refused, not ignored.** The call fails with
`NL2C_E_INVALID_INPUT` and `data.code === "SESSION_NOT_CONFIGURED"`, and nothing is
appended anywhere. A non-string or blank `sessionId` is a `-32602` argument error.

Responses keep every existing field. A session call adds:

- `turnIndex` — the 0-based index of the turn just appended;
- `standaloneQuestion` — the self-contained question that was answered;
- `resolvedBy` — `"edit"`, `"rewrite"` or `"standalone"`.

A call without `sessionId` behaves exactly as before; no turn is recorded.

### The prompt rule on a rewrite turn

The shipped SQL recipe (`macsql-bird`) is a whole-prompt template and has no slot for a
dialogue block. A stateless question keeps that shipped prompt unchanged. A rewrite
turn that must carry the bounded card answers through the **assembled** recipe, which
has the slot, and the payload's `promptRecipe` says `"assembled"` instead of
`"shipped-sql"`. That is the only prompt switch a session makes.

## 3. CLI: `nl2charts ask --session`

```sh
nl2charts ask --db sales.sqlite --question "How many orders?" \
  --llm https://api.deepseek.com/v1 --model deepseek-chat --session planning

nl2charts ask --db sales.sqlite --question "same question" \
  --llm https://api.deepseek.com/v1 --model deepseek-chat --session planning
```

`ask` prints one JSON payload on stdout (the same shape `ask_question` returns: `sql`,
`columns`, `rows`, the repair record, and `turnIndex` / `standaloneQuestion` /
`resolvedBy` when a session is used). With `--session <id>`, each turn is appended to a
JSONL journal: one object per line, the same `ConversationTurn` shape the store returns.

- The journal lives under the cache directory: `NL2CHARTS_CACHE_DIR` if set, else
  `$XDG_CACHE_HOME/nl2charts`, else `~/.cache/nl2charts`, in `sessions/<id>.jsonl`.
- Session ids may contain letters, digits, `.`, `_` and `-` (no path separators).
- `nl2charts ask --session` (no value, or `--session=`) lists the session ids.
- `nl2charts ask --clear-session <id>` removes one journal (removing a missing one
  succeeds).
- A refusal is exit code 1 with the message and detail code on stderr, e.g.
  `NL2C_E_INVALID_INPUT: ... [SESSION_SCOPE_CHANGED]`. Command-line errors exit 2.

## 4. Host memory, optionally: `DialogueContextPort`

`createConversation` accepts a `DialogueContextPort` (exported from
`@agentix-e/nl2charts-ai`):

```ts
export interface DialogueContextPort {
  render(request: { state: DialogueState; depth?: number; maxChars?: number }): string;
}
```

The default port is the bounded card over the last `depth` turns. A host memory can
choose which turns enter the prompt. Two invariants hold regardless of the port: the
card is prompt text only (it cannot edit a query, bypass the compiler or change a
result), and a port that throws or returns a non-string is treated as an empty card,
which leaves the prompt byte-identical to a run without dialogue.

The host-side fixture at `test/fixtures/cortex/adapter.ts` shows the shape: a cortex
adapter implements `DialogueContextPort` over cortex's `answer(question, context,
sessions)` contract, asking which earlier turns matter and bounding the answer by
`maxChars`, falling back to the default card on an abstain or a failure. It imports no
cortex module — the host interface is structural — and no product package imports it.

## 5. Host memory, optionally: microglia `RecallSource` seams

`docs/design/host-memory-contracts.md` names three `RecallSource` seams. The existing
connector already covers `repair-failure`; `test/fixtures/microglia/recall.ts` adds:

- `semantic-authoring` — recalled rules placed in front of the model that authors a
  semantic model from a brief;
- conversation feedback — a user's correction is filed as an `edit` on the trace, and the
  next session recalls the distilled lesson (via the `before-answer` seam).

`createMicrogliaRecallSource(host)` maps each seam to a microglia task, forwards the
request's `schemaDigest` and code as scope fields, forwards optional budget knobs,
returns `undefined` for an empty or suppressed pack, and swallows (and reports) a
throwing host. Recalled text is prompt knowledge only; it never edits a metric
definition or a result.

### Zero-call ceilings

Before any paid arm, each seam was priced over the frozen artifacts in this repository
(`test/fixtures/host-seams-ceiling.ts`, zero model calls):

| Seam | Population | Frozen failures | Reachable upper bound | Bar | Verdict |
| --- | --- | --- | --- | --- | --- |
| `semantic-authoring` | 18 scenarios (15 model, 1 clarification, 2 refusal) | 0 | 15 | 16 net | closed in writing |
| conversation feedback | 21 turns (19 rule turns exact, 2 adversarial refusals) | 0 | 2 | 16 net | closed in writing |

Both upper bounds sit below the 16-net-win bar the repository uses for host-memory arms,
so neither seam is dispatched. A seam would need a new frozen failure set to clear its
ceiling.

## 6. What the product does not depend on

`gate:layering` and the export checks enforce that no published package imports cortex
or microglia. The fixtures live under `test/fixtures/` and type both libraries
structurally; a host copies or writes its own adapter against the generic contracts.
