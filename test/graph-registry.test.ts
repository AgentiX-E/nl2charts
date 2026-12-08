/**
 * The ledger a graph number resolves against, checked against the grid it claims to cover.
 *
 * `eval/graph/metrics.json` says of itself that it is "what a registry row resolves against". Until
 * this file existed, nothing resolved against it: the two graph rows in `eval/benchmarks.ts` cited
 * three run ids in prose, and the board itself was fifteen dispatches stale — it held four `cypher`
 * and `sparql` arms from one evening and none of the seven `cinema` arms, including the two that
 * shipped the empty-result turn. A document nothing reads is a document that drifts, and this one
 * had drifted by two rounds of claims.
 *
 * So the registry is read here, twice, in the two directions that matter:
 *
 * 1. **the grid is total** — every (suite, arm) the runner accepts either has a row here or is
 *    declared in `eval/graph/registry.ts` with a reason. This is the direction that catches "an arm
 *    shipped and nobody measured it", which is exactly what happened to `llm-retry` and its control.
 * 2. **every row can be traced** — each row names the dispatch that uploaded its artifact, and the
 *    file's `runs` list is exactly the set of dispatches those rows came from. A row whose artifact
 *    name is one of thirty runs' names is a number without a source, and a `runs` entry that bought
 *    no row is a citation a reader cannot follow.
 *
 * The second direction is also why the declaration table cannot rot: an entry that has since been
 * measured fails here as loudly as a cell that was never measured, so the table can only shrink, and
 * every shrink is a dispatch rather than an edit.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BENCH_ARMS, GRAPH_BENCH_SUITES, parseArmArgs } from '../eval/graph/run.js';
import { UNMEASURED } from '../eval/graph/registry.js';

interface RegistryArm {
  readonly name: string;
  readonly samples: number;
  readonly pass: { readonly mean: number; readonly interval: readonly [number, number] };
  readonly provenance: { readonly artifact: string; readonly run?: string; readonly commit?: string };
  readonly tokens: { readonly prompt: number; readonly completion: number };
}

interface Registry {
  readonly instrument: string;
  readonly runs?: readonly string[];
  readonly boards: readonly {
    readonly name: string;
    readonly questions: number;
    readonly arms: readonly RegistryArm[];
  }[];
}

const REGISTRY = JSON.parse(readFileSync('eval/graph/metrics.json', 'utf8')) as Registry;

/** Whether the runner accepts this pair, derived from the runner rather than from a second list. */
function accepted(suite: string, arm: string): boolean {
  try {
    parseArmArgs(['--suite', suite, '--arm', arm]);
    return true;
  } catch {
    return false;
  }
}

const key = (suite: string, arm: string): string => `${suite}:${arm}`;

/** Every cell the registry holds, spelled the way the declaration table spells it. */
const measured = new Set(REGISTRY.boards.flatMap((board) => board.arms.map((arm) => key(board.name, arm.name))));

/** Every cell the runner can be asked for. The grid, not the readings. */
const grid = GRAPH_BENCH_SUITES.flatMap((suite) => BENCH_ARMS.filter((arm) => accepted(suite, arm)).map((arm) => key(suite, arm)));

describe('the grid the runner can measure, and the cells with a reading', () => {
  it('holds a board for every corpus the runner names, and no board for a corpus it does not', () => {
    expect(REGISTRY.boards.map((board) => board.name).sort()).toEqual([...GRAPH_BENCH_SUITES].sort());
    for (const board of REGISTRY.boards) expect(board.questions).toBe(20);
  });

  it('measures a cell or declares it, and never both', () => {
    // The two failures this separates: a cell in the grid with nothing behind it is an arm nobody
    // can quote, and a declaration that outlived its reading is a sentence about a gap that closed.
    const declared = new Set(UNMEASURED.map((cell) => key(cell.suite, cell.arm)));
    const undeclared = grid.filter((cell) => !measured.has(cell) && !declared.has(cell));
    expect(undeclared).toEqual([]);
    const stale = [...declared].filter((cell) => measured.has(cell));
    expect(stale).toEqual([]);
    const phantom = [...declared].filter((cell) => !grid.includes(cell));
    // A declaration for a pair the runner refuses is a claim about a reading that could not exist.
    expect(phantom).toEqual([]);
  });

  it('declares a cell with a reason and a price, not with an apology', () => {
    for (const cell of UNMEASURED) {
      expect(cell.why.length).toBeGreaterThan(80);
      expect(cell.cost).toMatch(/^¥\d/);
    }
  });

  it('carries the arms the two rounds that shipped the turn measured', () => {
    // The specific regression: `llm-retry` and its control were dispatched on `cinema` three times
    // and registered zero times, so the reading that moved the product default had no row. Named
    // here rather than derived, because the point of this assertion is that these two names exist in
    // the ledger at all.
    const cinema = REGISTRY.boards.find((board) => board.name === 'cinema');
    const arms = cinema?.arms.map((arm) => arm.name) ?? [];
    expect(arms).toContain('llm-retry');
    expect(arms).toContain('llm-retry-blind');
    expect(arms).toContain('llm-link');
  });
});

describe('the dispatch behind every row', () => {
  it('names the run that bought it, on the row rather than only on the file', () => {
    const rows = REGISTRY.boards.flatMap((board) => board.arms);
    const untraced = rows.filter((arm) => arm.provenance.run === undefined).map((arm) => arm.provenance.artifact);
    expect(untraced).toEqual([]);
  });

  it('cites exactly the dispatches its rows came from', () => {
    // Both directions: a run cited but unused is a reader following a link to nothing, and a run used
    // but uncited is a file-level provenance list that forgot the dispatch it is built on.
    const used = new Set(REGISTRY.boards.flatMap((board) => board.arms.map((arm) => String(arm.provenance.run))));
    expect([...(REGISTRY.runs ?? [])].sort()).toEqual([...used].sort());
  });

  it('keeps the artifact name the workflow uploaded, not a path on somebody\'s disk', () => {
    for (const board of REGISTRY.boards) {
      for (const arm of board.arms) {
        expect(arm.provenance.artifact).toMatch(/^graph-(cypher|cinema|sparql)-[a-z-]+\.json$/);
      }
    }
  });

  it('reads a board at one commit when its rows name one', () => {
    // A board is a claim about a corpus, not a scrapbook of runs. Rows from two commits describe two
    // pieces of software, and a pair drawn across them reads as a lever — this file's first rebuild
    // produced exactly that (+7/−0 on the second graph, from a baseline read before a prompt repair
    // and an arm read after it). Rows that predate the field are allowed to say nothing; a board
    // whose rows do speak must speak with one voice.
    for (const board of REGISTRY.boards) {
      const named = new Set(
        board.arms.map((arm) => arm.provenance.commit).filter((commit): commit is string => commit !== undefined),
      );
      expect(named.size).toBeLessThanOrEqual(1);
    }
  });

  it('holds one row per arm per corpus, so no cell is measured twice under one name', () => {
    for (const board of REGISTRY.boards) {
      const names = board.arms.map((arm) => arm.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });
});

describe('what a row says', () => {
  it('keeps its rate inside the interval its own denominator allows', () => {
    // Twenty questions cannot support an interval narrower than the binomial one, and a row whose
    // mean falls outside its own interval is a row assembled from two different corpora.
    for (const board of REGISTRY.boards) {
      for (const arm of board.arms) {
        const rate = arm.pass.mean / board.questions;
        expect(arm.pass.interval[0]).toBeLessThanOrEqual(rate + 1e-9);
        expect(arm.pass.interval[1]).toBeGreaterThanOrEqual(rate - 1e-9);
      }
    }
  });

  it('records a token count for every arm that called a model, and none for the one that did not', () => {
    for (const board of REGISTRY.boards) {
      for (const arm of board.arms) {
        if (arm.name === 'rules') expect(arm.tokens.prompt + arm.tokens.completion).toBe(0);
        else expect(arm.tokens.prompt).toBeGreaterThan(0);
      }
    }
  });
});
