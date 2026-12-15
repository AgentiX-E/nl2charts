/**
 * Which leaderboards this repository can put a number on, and which it cannot — as data a gate reads.
 *
 * Every claim of the form "we are 16.15pp behind the leader" rests on two facts that are usually
 * prose: the corpus was scored, and the metric the leaderboard ranks by was computed. Prose rots.
 * A number is copied into a document from a run three rounds old, the harness that produced it is
 * deleted, and the sentence survives the thing it described. This file is the other way round: each
 * benchmark is a row with the corpus it is scored on, the metrics it is ranked by, a status, and a
 * reading that a machine resolves. `pnpm bench:coverage` refuses a row that claims a reading the
 * repository cannot resolve, and refuses a missing row for a leaderboard the plan names — so the
 * table in the documentation and the state of the code cannot drift apart without a red build.
 *
 * The four statuses are deliberately about *evidence*, not about effort:
 *
 *   - `measured` — a number exists in this repository, at the file and path cited, over the
 *     denominator the leaderboard reports. The gate resolves it and refuses the row if the value is
 *     not a finite number.
 *   - `partial` — a number exists, but over a narrower denominator than the leaderboard's. The row
 *     must say which, because this repository has already published one reading taken on 600
 *     questions beside a leaderboard number taken on 1,532 and called the difference a capability
 *     gap. A subset reading is a real reading; it is not that row.
 *   - `instrumented` — the metric and the harness exist, but no dispatch has produced a number. That
 *     is a different absence from "we never built it", and a plan written from this table has to be
 *     able to tell them apart: one needs a run, the other needs a corpus.
 *   - `absent` — the corpus is not in this repository and no harness reads it. The row must say what
 *     building it would take, because "not measured" is not a plan.
 *
 * The row set is checked against `REQUIRED`, the leaderboards the project plan commits to. Removing
 * a row is therefore a failing build rather than a quiet edit, which is the property a coverage
 * table needs if it is going to be read as a coverage table.
 */
import { readFileSync } from 'node:fs';
import { isEntry } from './entry.js';

/**
 * The four fields the plan commits to, in the order a reader meets them.
 *
 * `text2cypher` and `text2sparql` were missing from this union for two rounds while the products
 * themselves shipped — the type said the project had two fields because the *registry* had two, and
 * a coverage table that cannot name a field cannot report it as uncovered. The order is also the
 * print order, which is why it is a value and not four string literals in a loop.
 */
export const DOMAINS = ['text2sql', 'text2viz', 'text2cypher', 'text2sparql'] as const;
export type Domain = (typeof DOMAINS)[number];
export type Status = 'measured' | 'partial' | 'instrumented' | 'absent';

/** A number in this repository, and what kind of number it is. */
export interface Reading {
  /** File the number lives in, relative to the repository root. */
  readonly file: string;
  /** Path into that file. `#name=value` picks the array element whose `name` equals `value`. */
  readonly path: readonly string[];
  /** `run` is an observed value, `floor` is the minimum a rerun may land on, `census` is a count. */
  readonly kind: 'run' | 'floor' | 'census';
  /**
   * What the number counts. A reading in percent is bounded by 100; a count of figures is not, and
   * inferring the unit from the size of the number is how 664 became "664 percent" the first time
   * this table was written. Absent means percent, which is what a leaderboard row almost always is.
   */
  readonly unit?: 'percent' | 'count';
  readonly note: string;
}

/**
 * What a reader can do with the system that holds a leaderboard's number.
 *
 * Mirrors `INTAKE_STATUS` in `eval/competitors/intake.ts` on purpose: a rival row that says
 * `released` promises a checkout, and `none` means the corpus has no published comparison at all —
 * which is a finding about the field, not an absent cell in a table. Reusing four of the five words
 * keeps the coverage column and the intake table from disagreeing about the same system.
 */
export const RIVAL_AVAILABILITY = ['released', 'partial', 'paper-only', 'unreproducible', 'none'] as const;
export type RivalAvailability = (typeof RIVAL_AVAILABILITY)[number];

/**
 * The competitor a leaderboard is measured against, as data rather than as a sentence.
 *
 * This exists because the comparison column was prose for nine rows and nobody could tell which
 * rows had one. A published accuracy is only a claim once its four coordinates are written down:
 * the split it was read on, the conditions that produced it (hints, calls, training), the model the
 * authors used, and what a reader can do with the system. That is rule D58, and these fields are
 * where it is enforced rather than quoted. `score` is null only for `none`; a row that claims no
 * rival but carries a number is the shape that turned DAIL-SQL's test EM into a dev one.
 */
export interface Rival {
  readonly system: string;
  /** The number, in the metric's own unit. Null only when `availability === 'none'`. */
  readonly score: number | null;
  readonly metric: string;
  /** The split and its size: `dev (1,034)`, `test (2,147)`, `Mini-Dev (498)`. */
  readonly split: string;
  /** Conditions that change the number: hints, self-consistency, call count, training. */
  readonly conditions: string;
  /** The authors' model, and whether it was trained for this benchmark. */
  readonly model: string;
  readonly availability: RivalAvailability;
  /** The URL a reader opens to check the number. */
  readonly evidence: string;
  /** When the evidence was last read, `YYYY-MM-DD`. */
  readonly checkedAt: string;
  /** Why this number is the one quoted, or why no rival exists. */
  readonly note: string;
}

export interface Benchmark {
  readonly id: string;
  readonly domain: Domain;
  readonly name: string;
  readonly source: string;
  readonly corpus: string;
  readonly metrics: readonly string[];
  /**
   * Metrics this row's leaderboard publishes that this repository has no number for yet.
   *
   * They belong in the row rather than outside it, because a field the table cannot name is a gap
   * nobody reads as one — but they must not be printed as if they carried the row's number. Before
   * this field the CypherBench row said `EX/PSJS = 68.06`, which claimed two measurements and
   * showed one; the column is instrumented (`eval/graph/psjs.ts`) and its cell is empty until a
   * model arm is dispatched.
   */
  readonly awaiting?: readonly string[];
  /**
   * The row's other columns, each with its own reading.
   *
   * A leaderboard row is a row: CypherBench publishes EX, PSJS and executable for the same 2,348
   * questions, and a row that names three metrics and resolves one number is the mistake this file
   * already paid for once (`EX/PSJS = 68.06`). `metrics[0]` with `reading` is the headline column;
   * everything else is here, so each number is resolved from the file rather than written into a
   * sentence.
   */
  readonly also?: readonly { readonly metric: string; readonly reading: Reading }[];
  readonly status: Status;
  readonly reading?: Reading;
  /** Present iff the reading covers fewer questions than the leaderboard's denominator. */
  readonly narrowed?: Narrowed;
  /** The leaderboard's comparison, as data. Every REQUIRED row carries one. */
  readonly rival?: Rival;
  /** Why there is no number, and what would produce one. Required unless `measured`/`partial`. */
  readonly gap: string;
}

/**
 * The denominator a reading was taken on, when it is not the leaderboard's.
 *
 * A rate is a claim about a set of questions, so a rate over 600 of 1,532 is a different claim and
 * not a smaller version of the same one. This repository has already paid for that lesson: 63.67%
 * on the 600-question subset sat in a report beside 62.34% on the full split as if the two were
 * ordered, and a reader comparing them read a sampling difference as progress. The field exists so
 * the sentence "56.56% R-VES" cannot be written without the number of questions it is about.
 */
export interface Narrowed {
  readonly scored: number;
  readonly of: number;
  readonly why: string;
}

export const BENCHMARKS: readonly Benchmark[] = [
  {
    id: 'wikisql',
    domain: 'text2sql',
    name: 'WikiSQL dev (EX)',
    source: 'https://github.com/salesforce/WikiSQL',
    corpus: '8,421 dev questions over 2,630 tables of one SQLite file: single-table, one condition per query',
    metrics: ['EX'],
    status: 'measured',
    reading: {
      file: 'eval/baseline/wikisql.json',
      path: ['exactPct'],
      kind: 'run',
      unit: 'percent',
      note: 'one call a question, no candidate set and no repair loop; `exact` and `bag` are the same '
        + 'count (7,183), so the leaderboard\'s ordered comparison costs nothing here; 14 statements '
        + 'did not execute and stay in the denominator',
    },
    rival: {
      system: 'SeaD + execution-guided decoding',
      score: 93,
      metric: 'test EX',
      split: 'test (8,421)',
      conditions: 'fine-tuned, execution-guided decoding',
      model: 'fine-tuned BERT encoder',
      availability: 'paper-only',
      evidence: 'https://github.com/salesforce/WikiSQL',
      checkedAt: '2026-11-27',
      note: 'Published test EX. Fine-tuned on train, so it is a capability ceiling this training-free '
        + 'row is not compared against on equal terms; the honest comparator is the zero-shot band.',
    },
    gap:
      'The number is dev, a chat-tier model and no training. Every published WikiSQL figure above 90% '
      + 'is a fine-tuned system on test (SeaD+EG 93.0), so this row is comparable to a zero-shot '
      + 'baseline and not to the leaderboard\'s top: the honest statement is "85.30% single-call on '
      + 'dev", with the model and the split attached, and the leaderboard comparison written against '
      + 'the systems that trained nothing. Two rendering defects were found before this reading and '
      + 'are recorded in `docs/benchmarks.md`: the corpus\'s databases name their columns `col0…` '
      + 'while its JSON names them `Pick…`, and store their text folded while the JSON keeps the '
      + 'page\'s case. Sending the JSON\'s names and case scored 0 of 40 on a pilot; sending the '
      + 'engine\'s scored 35 of 40, and the full split followed from there.',
  },
  {
    id: 'spider-dev',
    domain: 'text2sql',
    name: 'Spider 1.0 dev (EM and EX)',
    source: 'https://yale-lily.github.io/spider',
    corpus: '1,034 dev questions over 20 databases; 200 databases and 10,181 questions in the corpus',
    metrics: ['EM', 'EX'],
    status: 'measured',
    reading: {
      file: 'eval/baseline/spider.json',
      path: ['exactAfterNormalize'],
      kind: 'run',
      unit: 'percent',
      note: 'one call a question, chat tier, the `grammar` prompt, and the dialect the reference reads: '
        + '59.77% as written (618 of 1,034) and 61.90% after `eval/spider/normalize.ts` repairs four '
        + 'spellings the grammar does not have and no other. The 45 statements the grammar arm still '
        + 'had refused were eight mechanical classes, not a missing idea — 21 `<>`, 11 self-aliases, '
        + '4 `INNER JOIN`, 3 `CAST`, and 6 that no repair can reach — and the 22 of them that were '
        + 'right are why this number is cited rather than the prompt one. Refusals stay in the '
        + 'denominator at both readings, because Spider scores them zero',
    },
    rival: {
      system: 'Graphix-T5-3B + PICARD',
      score: 77.1,
      metric: 'dev EM',
      split: 'dev (1,034)',
      conditions: 'fine-tuned T5-3B, PICARD constrained decoding, database content used',
      model: 'fine-tuned T5-3B (no LLM)',
      availability: 'released',
      evidence: 'https://www.sota2.com/research/sota/text-to-sql-on-spider-1-0-dev',
      checkedAt: '2026-11-27',
      note: 'The top of the published dev-EM band and the number this row is measured against. '
        + 'A reading from 2026-11-27 found two independent leaderboards agreeing on 77.1 dev EM for '
        + 'Graphix-3B+PICARD. The same audit corrected a transcription in docs/benchmarks.md that had '
        + 'filed DAIL-SQL + GPT-4 at 66.5 under dev EM: the authors publish Dev EM 70.0 / Test EM 66.5 '
        + '/ Dev EX 83.1 / Test EX 86.2, so 66.5 was a TEST number written in a dev column.',
    },
    gap:
      'The corpus is the databases, not the question file — `process_sql.get_sql` resolves every '
      + 'column through a `Schema` built from a live SQLite file — and the twenty `.sqlite` files '
      + 'ship only inside a 350 MB `spider_data.zip` this repository cannot reach. Four routes to '
      + 'that archive failed; the fifth is `eval/spider/fetch.mjs`, which takes the corpus\'s own '
      + '`tables.json` (810,971 B, fetched and pinned by sha256) and builds one database per '
      + 'database it declares. `get_schema` reads the catalogue — table names, column names, column '
      + 'order — and never a row, so a skeleton has the same schema as the official file, and the '
      + 'proof is the check `eval/spider/check.ts` already ran: **1,034 of 1,034 dev golds parse and '
      + 'read exact match against themselves** on 4.4 MB instead of 350 MB. An earlier round '
      + 'concluded rebuilding was impossible because one public schema export normalises '
      + 'identifiers (`PetType` arrives as `pet_type`, and 300 of 1,034 golds stop parsing); that '
      + 'finding stands against that export and does not generalise to the corpus\'s own. What is '
      + 'still missing is a reading: `eval/spider/ask.ts` asks the schema-only arm and '
      + '`eval/spider/score.ts` scores with the reference judge, both tested, neither dispatched.',
  },
  {
    id: 'bird-mini-dev',
    domain: 'text2sql',
    name: 'BIRD Mini-Dev (EX)',
    source: 'https://bird-bench.github.io/',
    corpus: '498 questions over 11 SQLite databases, the split CI runs on every commit',
    metrics: ['EX'],
    status: 'measured',
    reading: {
      file: 'eval/baseline/bird.json',
      path: ['floors', 'minidev', 'macsql-prompt'],
      kind: 'floor',
      unit: 'percent',
      note: 'the floor a rerun may not fall below, taken on `macsql-prompt` — the arm the product '
        + 'sends. Until round 200 this row cited `select` and said why: no Mini-Dev reading of the '
        + 'shipped arm existed, because the only way to run one arm was to edit the chain and push. '
        + 'It exists now (64.31% on 496 questions, run 45846766964, dispatched with one arm and no '
        + 'control), so the number a reader quotes is the one the product would have produced',
    },
    rival: {
      system: 'AskData',
      score: 78.49,
      metric: 'dev EX',
      split: 'dev (1,534)',
      conditions: 'training-free, 8+ calls, GPT-4o, database profile and value retrieval',
      model: 'GPT-4o',
      availability: 'paper-only',
      evidence: 'https://bird-bench.github.io/',
      checkedAt: '2026-11-27',
      note: 'The same published corpus, but the number is on dev(1,534), not this 498-question '
        + 'Mini-Dev split; the field top is cited for direction, not for a paired delta against 64.3.',
    },
    gap: '',
  },
  {
    id: 'bird-dev',
    domain: 'text2sql',
    name: 'BIRD dev (EX)',
    source: 'https://bird-bench.github.io/',
    corpus: '1,532 scored questions over 11 databases, the split the published leaderboard reports',
    metrics: ['EX'],
    status: 'measured',
    reading: {
      file: 'eval/baseline/bird-ves.json',
      path: ['ex'],
      kind: 'run',
      unit: 'percent',
      note: 'the arm that ships, on the denominator the leaderboard reports: `macsql-prompt`, 1,010 '
        + 'of 1,532 in run 44991167518 — 12.56pp behind the field top (AskData 78.49, training-free, '
        + 'GPT-4o, 8+ calls) and 7.27pp behind the top trained system (SQLConductor 73.2), which are '
        + 'two different claims. This row cited `select-mixed`\'s floor (62.5) and its 62.34 reading '
        + 'until this round, which was a true number about a true arm and the wrong arm: a leaderboard '
        + 'row is what a caller gets, `select-mixed` is the best of the selection family and does not '
        + 'ship, and the R-VES row beside this one has always been the shipped arm — the two rows '
        + 'disagreed about which arm this project sends, and nothing failed. `bird.json`\'s '
        + '`shippedBySplit` is that question as a field now, tied by tests to `SHIPPED_SQL`, to the '
        + 'ledger and to the reading here',
    },
    rival: {
      system: 'AskData',
      score: 78.49,
      metric: 'dev EX',
      split: 'dev (1,534)',
      conditions: 'training-free, 8+ calls, GPT-4o, database profile and value retrieval',
      model: 'GPT-4o',
      availability: 'paper-only',
      evidence: 'https://bird-bench.github.io/',
      checkedAt: '2026-11-27',
      note: 'The field top on the split the leaderboard reports: training-free, so this row and the '
        + 'top differ by procedure and model, not by a training budget. 12.56pp behind. A separate '
        + 'runnable competitor (MAC-SQL) is 3.92pp behind on a paired 498-question reading.',
    },
    gap: '',
  },
  {
    id: 'bird-dev-rves',
    domain: 'text2sql',
    name: 'BIRD dev (R-VES)',
    source: 'https://bird-bench.github.io/',
    corpus: 'the same 1,532 questions, ranked by the reward-weighted efficiency score',
    metrics: ['R-VES'],
    status: 'measured',
    reading: {
      file: 'eval/baseline/bird-ves.json',
      path: ['rves'],
      kind: 'run',
      unit: 'percent',
      note: 'the arm that ships, over the denominator the leaderboard reports: 59.81% over 1,532 '
        + 'questions, 1,010 of them answered correctly, three full runs landing 59.81 / 59.56 / '
        + '59.87, five timings a statement trimmed by median absolute deviation. It replaces a '
        + '600-question reading of `select-cross` (56.63) that this row carried as `partial` for two '
        + 'rounds, because the full-split version of the same measurement read 0.00% and exited 0: '
        + '`eval/bird/ves.ts` resolved the predicted statement from a `candidates` list that only a '
        + 'multi-candidate arm writes, never from the `sql` every artifact writes per case, so 1,010 '
        + 'correct answers arrived statement-less and were scored wrong. The floor on this corpus is '
        + '62.21 (every prediction replaced by its own gold): 3.72pp of the 6.12pp between EX 65.93 '
        + 'and this reading is the reward table\'s step at tau = 1, and 2.40pp is the shipped '
        + 'statements running slower than the gold they are equal to. That floor applies to every '
        + 'row on the leaderboard too, which is why the gap there is 2.92pp and here 6.12pp — a '
        + 'statement-speed difference, not a scoring one. §R-VES in docs/benchmarks.md.',
    },
    rival: {
      system: 'none published on this denominator',
      score: null,
      metric: 'R-VES',
      split: 'dev (1,532)',
      conditions: 'reward-weighted: penalises statement latency, so a rival EX number is not comparable',
      model: 'n/a',
      availability: 'none',
      evidence: 'https://bird-bench.github.io/',
      checkedAt: '2026-11-27',
      note: 'R-VES folds the reward table\'s step at tau=1 and statement speed into the score, so no '
        + 'rival EX on the leaderboard maps to it on one denominator: the 62.21 floor is every '
        + 'prediction replaced by its own gold, and even a perfect EX of 100 cannot reach 100 here. '
        + 'Recorded as no-rival rather than quoting an EX number under an R-VES heading.',
    },
    gap: '',
  },
  {
    id: 'text2vis',
    domain: 'text2viz',
    name: 'Text2Vis (top-1)',
    source: 'https://github.com/mizanurr/Text2Vis',
    corpus: '1,985 rows, 1,470 scored after unmapped labels; the product\'s own scorer',
    metrics: ['top-1'],
    status: 'measured',
    reading: {
      file: 'eval/text2vis/baseline.json',
      path: ['top1'],
      kind: 'run',
      unit: 'count',
      note: 'the shipped rule table; the model arms and the arbitration are recorded beside it',
    },
    rival: {
      system: 'none published on these rows',
      score: null,
      metric: 'top-1',
      split: '1,470 scored rows',
      conditions: 'no external system publishes an accuracy on this corpus',
      model: 'n/a',
      availability: 'none',
      evidence: 'https://github.com/mizanurr/Text2Vis',
      checkedAt: '2026-11-27',
      note: 'The corpus publishes no external top-1 accuracy on its 1,470 scored rows; the paper '
        + 'reports its actor-critic framework on a different split. A finding about the field, not '
        + 'an empty cell — recorded as no-rival rather than quoting an incomparable number.',
    },
    gap: '',
  },
  {
    id: 'text2vis-render',
    domain: 'text2viz',
    name: 'Text2Vis (render validity)',
    source: 'https://github.com/mizanurr/Text2Vis',
    corpus: 'the same rows, counted by figures that reach a PNG with no exception',
    metrics: ['validity'],
    status: 'measured',
    reading: {
      file: 'eval/text2vis/baseline.json',
      path: ['render', 'rendered'],
      kind: 'census',
      unit: 'count',
      note: 'a count of figures, floored as (rendered >= this, failed == 0)',
    },
    rival: {
      system: 'none published on these rows',
      score: null,
      metric: 'render validity',
      split: '1,470 scored rows',
      conditions: 'no external system publishes a render-validity figure on this corpus',
      model: 'n/a',
      availability: 'none',
      evidence: 'https://github.com/mizanurr/Text2Vis',
      checkedAt: '2026-11-27',
      note: 'This is a census of figures that reach a PNG (1,418 rendered, 0 failed), not a '
        + 'leaderboard metric; no rival publishes it. Recorded as no-rival with a count unit so '
        + '1,418 is never read as 1,418 percent.',
    },
    gap: '',
  },
  {
    id: 'nvbench2',
    domain: 'text2viz',
    name: 'nvBench 2.0 (F1@k under ambiguity)',
    source: 'https://nvbench2.github.io/ (arXiv:2503.12880)',
    corpus: '7,878 queries and 24,076 visualizations over 780 tables in 153 domains',
    metrics: ['F1@3', 'F1@5'],
    status: 'measured',
    reading: {
      file: 'eval/nvbench2/metrics.json',
      path: ['arms', 'selected', 'published', 'f1@3'],
      kind: 'run',
      note: 'F1@3 over the 750-question dev split on deepseek-reasoner with `count,corpus,corpus2,steps`: '
        + '32.23, against 26.28 for the chat tier with the same rules. The corpus supplied the control '
        + 'rather than a comparison: its own prompts, sent byte for byte on the same model, read 29.49 '
        + '(full basic, -2.74, 95% [-4.91, -0.46]) and 25.63 (six steps), so the 29.5 points between its '
        + 'published 58.96 and its own prompt re-read here belong to the model tier and not to the '
        + 'prompt. Ceiling 84.96. The 751-question **test** split holds four readings and the four '
        + 'pairs they make: the same arm twice (-0.08, 95% [-1.25, 1.08], the resolution), the shipped '
        + 'chat rules against the runner-up they beat on dev (+3.84, 95% [1.89, 6.01]), the tiers on '
        + 'one rule list (+6.63, 95% [4.60, 8.64]) and the tiers as each one ships (+2.71, 95% [0.74, '
        + '4.72], at 8.2x the bill). The third is a mechanism and the fourth is the product: the shipped '
        + 'chat arm is 3.84 points above the one the same-rules comparison held fixed, so the tier\'s '
        + 'advantage narrows to 2.71 and its pessimistic end falls under the resolution — which is why '
        + 'the default stays on the chat tier',
    },
    rival: {
      system: 'nvBench 2.0 prompting baseline',
      score: 58.96,
      metric: 'F1@3',
      split: 'dev (750)',
      conditions: 'the corpus\'s own prompting baseline, before the shipped rule bundle',
      model: 'not stated by the corpus (prompting, no training)',
      availability: 'released',
      evidence: 'https://nvbench2.github.io/',
      checkedAt: '2026-11-27',
      note: 'arXiv:2503.12880. The comparable reference: a prompted baseline on the same dev split, above the shipped '
        + '32.23. The trained leader Step-NL2VIS (81.50 F1@3 with SFT) is a different claim — this '
        + 'product does not train — so it is cited in the gap, not filed as the rival.',
    },
    gap:
      'Measured, and the number is a prompt arm rather than a trained system. `eval/nvbench2/'
      + 'fetch.mjs` pulls the two splits and the 803-table archive from jsDelivr (22 MB, pinned by '
      + 'digest; the 27.5 MB train split answers 403 there and is not needed). `eval/nvbench2/'
      + 'metadata.py` rebuilds the `raw_data/nvbench_metadata.json` the reference imports at module '
      + 'scope, which the checkout does not ship — and it rebuilds it from a rule the corpus itself '
      + 'demonstrates: read every column and type it by name and dtype, dropping nothing. The '
      + 'checkout\'s own filter stage cannot be what produced the checkout\'s data, because it would '
      + 'remove 42 fields that the shipped `table_schema` still lists (`formula_1`.number is 804 of 842 '
      + 'rows empty, `cre_Doc_Template_Mgt`.document_id holds ids like `16514113`, `college_2`.name '
      + 'holds `Álvarez`). Measured against `column_examples` — min/median/max for a quantitative column '
      + '— the map agrees on **8,952 of 8,952** field decisions, with 0 of 10,830 gold field references '
      + 'left untyped (the filtered rebuild left 243). `eval/nvbench2/judge.ts` is the port and '
      + '`eval/nvbench2/diff.py` is the evidence: the vendored reference and the port produce the same '
      + 'digest over all 1,501 preprocessed gold charts and the same F1@1/3/5 on both splits. The one '
      + 'number worth quoting before any model runs is **818 of 1,501 golds are transpose-equivalent** '
      + '(381 dev, 437 test) — that is how much of the reading the type map decides. Ten arms price '
      + 'the prompt in `metrics.json`, and every claim of a gain between them now carries a paired '
      + 'bootstrap interval: the ask sweep is inside the noise, `steps` clears it (+3.90, 95% '
      + '[1.99, 5.80] over 750 questions) and is worth nothing measurable on the reasoning tier, where '
      + 'the decomposition is already happening. Four more arms send the corpus\'s own prompts instead '
      + '(`metrics.json` `replicas`), which is what turns "our prompt may be the problem" into a '
      + 'measurement: none of the four reads above the shipped arm, and the corpus\'s full basic prompt '
      + 'reads 29.49, so the part of the gap a prompt explains is small and known. The wall the misses '
      + 'still hit is which column a sentence means (794 of 1,534 misses part on `field`), and what '
      + 'separates this arm from the leaderboard is now model strength and a step-trained decoder rather '
      + 'than the prompt: a *prompted* Qwen3-235B-Step reads 77.78 F1@5 and Step-NL2VIS 81.50 F1@3 with '
      + 'SFT.',
  },
  {
    id: 'viscodebench',
    domain: 'text2viz',
    name: 'VisCodeBench (seven metrics)',
    source: 'https://github.com/SAIPLL/VisCodeBench (arXiv:2611.02353)',
    corpus: '2,672 samples: GitHub-T2V 843, arXiv-T2V 805, OWID-T2V 1,024',
    metrics: ['execution', 'chart content', 'displayed data similarity', 'accessibility'],
    status: 'instrumented',
    rival: {
      system: 'VisCodeBench leaderboard best',
      score: 0.81,
      metric: 'displayed-data similarity (0–1)',
      split: '2,672 samples (843 / 805 / 1,024)',
      conditions: 'leaderboard-best submission; 0.69 on the hardest subset, 39–78s per request',
      model: 'not disclosed by the leaderboard',
      availability: 'unreproducible',
      evidence: 'https://github.com/SAIPLL/VisCodeBench',
      checkedAt: '2026-11-27',
      note: 'arXiv:2611.02353. A 0–1 similarity, not a percentage: bounded at 1, so it is stored as 0.81 and read with '
        + 'the metric unit attached. The score engine is public but the references are private, and this '
        + 'row is instrumented rather than measured, so the number is cited, never paired against a '
        + 'product reading.',
    },
    gap:
      'The harness now exists: `eval/text2vis/viscodebench-score.ts` ports every LLM-independent '
      + 'comparator in the upstream `t2v_eval` (Hungarian assignment, Mahalanobis scatter/discrete, '
      + 'arc-length continuous F1, chart-type set inclusion) and pins each to a scipy/numpy oracle in '
      + '`viscodebench-oracle.json`; `bench:text2vis:viscodebench-score` re-derives all 13 checks '
      + 'offline at ¥0. What it cannot produce is a number over the leaderboard denominator. The '
      + 'primary metric compares two log directories against **private** reference series held only '
      + 'by the Codabench server (competition 16125): a full-split score cannot exist in this '
      + 'repository, and publishing one would repeat the exact error the rival column was built to '
      + 'stop. That is why this row is `instrumented`, not `absent` (never built) and not `measured` '
      + '(a number held here). Two things remain before a reading is possible: (1) a code-emitting '
      + 'mode — the contract is Python written into a marked notebook region, not the chart spec this '
      + 'product emits — and a submission path that runs 2,672 generated programs in Docker with '
      + 'retries; (2) the accessibility metric, the only one reference-free, needs pytesseract OCR '
      + 'plus KMeans over rendered pixels, neither of which is present here, so it is deliberately '
      + 'not ported rather than faked. Generation for a 300-sample stratified pilot is ¥3–6 at '
      + 'deepseek-chat prices (3–6k prompt, 300–800 completion tokens, no judge model); the score '
      + 'itself is still computed on their server. This is an engineering gap, not a money gap.',
  },
  {
    id: 'cypherbench',
    domain: 'text2cypher',
    name: 'CypherBench (execution accuracy on the released test set)',
    source: 'https://aclanthology.org/2025.acl-long.438/ (ACL 2025)',
    corpus: '7,000 questions over eleven modern knowledge graphs; the released test set is 2,348 '
      + 'questions over seven of them',
    metrics: ['EX'],
    also: [
      {
        metric: 'PSJS',
        reading: {
          file: 'eval/graph/real-metrics.json',
          path: ['readings', 'pooled-arrow-364', 'psjs', 'rate'],
          kind: 'run',
          note: 'Provenance-subgraph Jaccard, same dispatch and same 2,348 questions. Printed as a '
            + 'fraction because the published row prints it that way (0.4591, 0.933).',
        },
      },
      {
        metric: 'executable',
        reading: {
          file: 'eval/graph/real-metrics.json',
          path: ['readings', 'pooled-arrow-364', 'executable', 'rate'],
          kind: 'run',
          note: 'The share of statements the store accepted, same dispatch and same 2,348 questions. '
            + 'The reference row prints this one as a fraction too (0.8739, 0.9983).',
        },
      },
    ],
    status: 'measured',
    reading: {
      file: 'eval/graph/real-metrics.json',
      path: ['readings', 'pooled-arrow-364', 'exPercent'],
      kind: 'run',
      note: 'All 2,348 released questions over all seven released graphs, in one dispatch on one '
        + 'commit (`c32218cc`, run `49479122908`), arm llm-link-exemplar-mask-resolve-retry-arrow at '
        + 'three masked cross-schema examples per question, deepseek-chat, three passes: **1,978/2,348 = '
        + '84.24% EX, PSJS 0.9001, executable 99.57%**, ¥16.79 list (6,240,957 prompt / 537,913 '
        + 'completion / 4,336,792 cached tokens, 69.5% of the prompt column served from the provider '
        + 'cache). This is the arm the round 364 arrow probe promoted: paired per question against '
        + '`pooled-quoting-330` (the previous default, 1,899/2,348 = 80.88%), **151 won, 72 lost, exact '
        + 'McNemar p = 1.31e-7, +3.36pp**, and all seven graphs rose. The probe was adopted on 75 '
        + 'questions, 69 of which ended correct (42 won, 27 kept a pass the baseline retry also found); '
        + '3 lost a baseline-correct answer, all in politics, where the gold counted a directed '
        + 'relationship as undirected. The remaining net gain is endpoint variance on the 2,273 '
        + 'unaffected questions. It adds no model call: the probe intercepts EMPTY before the retry '
        + 'turn and saves that call on every adopted reversal (¥16.79 against ¥17.53). All 29 '
        + 'boolean-gold questions stayed correct. The seven shard rates are in '
        + '`readings.pooled-arrow-364.graphs` and their mean (85.45) is not the pool: flight_accident '
        + 'is 189 questions and movie is 401. This is the arm `eval/graph/default-arm.json` names, so '
        + 'the row and the product default are the same reading.',
    },
    rival: {
      system: 'CypherGuard',
      score: 88.50,
      metric: 'EX',
      split: 'test (2,348, seven graphs)',
      conditions: 'gpt-5.4-mini, zero-shot plan plus database-grounded correction; no training',
      model: 'gpt-5.4-mini + correction stage (training-free)',
      availability: 'paper-only',
      evidence: 'https://arxiv.org/html/2610.41755',
      checkedAt: '2026-12-08',
      note: 'Table 5 of arXiv:2610.41755 reports 88.50 overall against a 63.42 zero-shot baseline on '
        + 'the same 2,348 questions, and lists the published references on that split: CypherSmith '
        + '74.80 (data-augmentation fine-tuned), Cypher-RI 69.59 (7B, RL-trained), claude-3.5-sonnet '
        + '61.58, gpt-4o 60.18, qwen2.5-72b 41.87 and gpt-4o-mini 31.43, all zero-shot. The '
        + 'training-free ceiling is therefore 60.18 zero-shot before correction and 88.50 with one — '
        + 'and the correction stage is the same lever this repository already ships as two structural '
        + 'rewrites, which is why the row is filed as instrumented rather than absent. '
        + 'Its drop-one ablation (Table 9, weighted over the seven graphs) splits the +25.08 into: '
        + 'execution loop +10.78, few-shot exemplars +6.60, rule library +4.39, literal grounding '
        + '+2.34, shape exemplars +1.24. That is the route from this row\'s 77.04 to the top of the '
        + 'table, and it is a per-stage route rather than a prompt-tuning one: the stages are '
        + 'retrieval, execution feedback and a schema-conditioned rule library, none of which this '
        + 'repository has. The corpus for exemplars ships in the same release (`train.json`, 45.6 MB) '
        + 'and has never been fetched, which is the first item on the plan for that reason.',
    },
    gap:
      'The row is complete: three columns, seven shards, 2,348 of 2,348 questions, one commit. '
      + 'What is left is the distance to the top of the table, and it is not a corpus problem. '
      + 'Read the two per-question columns against the rival\'s: **PSJS 0.9001 against 0.933 is 0.033 '
      + 'behind, while EX 84.24 against 88.50 is 4.26 behind**. The pipeline now fetches almost the '
      + 'subgraph the question is about — the provenance column is close to the rival\'s — and the '
      + 'remaining gap is in the questions it still fails to answer. That separates the remaining work '
      + 'from a prompt-tuning exercise and points at the stages the rival prices: its drop-one '
      + 'ablation splits the +25.08 into execution loop +10.78, few-shot exemplars +6.60, rule '
      + 'library +4.39, literal grounding +2.34 and shape exemplars +1.24. '
      + 'The path to it is one dispatch per change, and it was paid for twice: the first reading of '
      + '`nba` alone was 6/270 (2.22%), then 178, then 195, then 201. '
      + 'The first paid reading of the same shard was **6/270 (2.22%)**, and the difference was not '
      + 'the model: the schema reader had left `name`, `description` and `aliases` out of the '
      + 'vocabulary — the release\'s `*_schema.json` declares only descriptive columns, while every '
      + 'gold query binds a constant to `{name: …}` — and it had declared the loader\'s key `id` '
      + '(a UUID) as the identifier property. Every generated constant was therefore matched '
      + 'against a UUID: 151 of the 270 questions returned no rows and were refused as empty. With '
      + '`name` declared and `id` removed from the prompt, the same 270 questions answer 178. '
      + 'The pipeline is the shipped one: `llm-link-exemplar-mask-resolve-retry-arrow` at three '
      + 'masked cross-schema examples, on `deepseek-chat`. '
      + '`graph-real.yml` runs one graph per job (the archives total 1.82 GB; the seven stores want '
      + '64 GB together, which is why they do not run together) and merges the seven with four '
      + 'guards — every graph exactly once, each question once, the union equal to the corpus, and '
      + 'one commit. The merge is ¥0 and the seven shards are ¥11.81. '
      + 'Both per-question columns are ported literally from the release (PSJS: 236 lines with its '
      + 'own `UNION` and `CALL {}` branches; executable: fifteen). The one deliberate departure is '
      + 'that their variable extractors recognise a backticked identifier, because this pipeline '
      + 'writes `` (`p`:`Person`) `` and the reference `\\((\\w+)` read that as binding nothing: 1,800 '
      + 'questions were scored against an empty provenance set before it was found, and the '
      + 'comparability that matters — the denominator, and byte-identical output on a statement '
      + 'with no backticks — is held by tests. '
      + 'The instrument\'s own calibration still stands: running the **human** query on an embedded '
      + 'engine reproduces the shipped answer for 213/270 (78.9%) and executes 237/270 (87.8%), '
      + 'which is why the leaderboard column has to come from Neo4j rather than an equivalent '
      + 'engine.',
  },
  {
    id: 'spider4sparql',
    domain: 'text2sparql',
    name: 'Spider4SPARQL (execution accuracy)',
    source: 'https://arxiv.org/abs/2309.16248',
    corpus: '1,034 question/SPARQL pairs over the twenty Spider dev databases '
      + '(`nl_sparql_pairs/dev/dev.json`, the split the published rows are quoted on); 8,659 more in train',
    metrics: ['EA'],
    status: 'measured',
    reading: {
      file: 'eval/baseline/spider4sparql-arm.json',
      path: ['accuracyPercent'],
      kind: 'run',
      unit: 'percent',
      note: "one call a question through the product's own generator, no options set, then the three "
        + 'corrections the pipeline applies to what came back: the grammar repair, the turn for an answer '
        + 'that ran and matched nothing, and the vocabulary repair, which rewrites a name the graph does '
        + 'not hold and costs nothing. 689 of 1,034 (66.63%), read 1,028 of the 1,034 and right on '
        + '66.83% of those, with no refusal. The chain, one step per line: 636 was round 339\'s dispatch, '
        + '630 the same answers on a board that could read 966 questions because `wta_1` ships truncated '
        + '(round 346), 677 once the whole board could be scored, and 687 after the vocabulary repair '
        + '(+11, -1, exact McNemar p = 0.0063, zero calls). The two correction turns on their own read '
        + '618 -> 630 = +12 at p = 0.050, short of the line. Two conventions are counted beside the row: '
        + '162 of the 1,034 golds return no rows, so the judgeable reading is 599 of 872 (68.69%) and '
        + 'the blank golds drag the headline down rather than inflating it — 88 answers are right by '
        + 'returning nothing, including the one the vocabulary repair cost; and 41 answers are the gold\'s '
        + 'rows in another column order, which puts what this build could reach at 730 of 1,034 (70.60%). '
        + 'A second 52 answers are the gold\'s table with one side\'s columns missing (33 wider, 19 '
        + 'narrower), and the habit behind the wider ones is right 285 times, which is why the 33 are not '
        + 'a free 3.1 points. With both conventions set aside the same answers read 782 = 75.63%. '
        + 'Every earlier reading is kept beside it: 550 (53.19%) measured as a repeat of 539 (52.13%), '
        + 'which is the arm\'s own noise floor at 7.77% of verdicts, and 53.77% before that, produced by '
        + 'a prompt that lived in the harness rather than in the product',
    },
    rival: {
      system: 'SCHEMAFORGE',
      score: 64.18,
      metric: 'EA',
      split: 'test (1,034)',
      conditions: 'counterfactual schema validation over a heterogeneous KG; no fine-tuning of the benchmark',
      model: 'not stated in the abstract of arXiv:2508.01815 (agentic, schema-realisation stage)',
      availability: 'paper-only',
      evidence: 'https://www.arxiv.org/pdf/2508.01815',
      checkedAt: '2026-12-08',
      note: 'Table 3 of arXiv:2508.01815 gives 64.18 ± 1.29 EA for SCHEMAFORGE, against AutoGen '
        + '54.86 ± 1.73, ReAct 50.27 ± 1.94, CoT-Planner 46.38 ± 1.76, a vanilla LLM 38.91 ± 1.51 '
        + 'and fine-tuned ValueNet4SPARQL 42.36 ± 1.18. The benchmark paper itself (arXiv:2309.16248) '
        + 'reports 27 / 41 / 42 for T5-Small / ValueNet4SPARQL / T5-Base fine-tuned and 8% zero-shot '
        + 'for GPT-3.5, 45% at ten shots — the numbers that make "no number" the wrong reading of a '
        + 'prompt-only system on this task.',
    },
    gap:
      'This reading is dev and the published rows are test, so 66.63 is a level and not a placing: it '
      + 'sits 2.45 points above SCHEMAFORGE\'s 64.18, and that comparison crosses a split as well as a '
      + 'method, which is why this row claims a level and not a rank. The ranking that matters is the '
      + 'test split, and no submission of this repository has been scored on it. '
      + 'The measurement is one call a question plus the three corrections the pipeline applies to what '
      + 'came back — a grammar repair, a turn for an answer that matched nothing, and a free rewrite of '
      + 'a name the graph does not hold — and every one of them is paired per question rather than '
      + 'compared across dispatches. Two dispatches '
      + 'of one arm under the harness prompt this round retired differ by 4.24% of verdicts (41 '
      + 'discordant pairs of 966, exact McNemar p = 0.533), so a difference under about one point on '
      + 'this board cannot be read from two separate dispatches; every arm-to-arm claim here carries a '
      + 'paired count. The empty turn is priced the same way and lands short of the line: 150 calls, 22 '
      + 'answers fixed against 10 returned, discordant 3.31% of 966, exact McNemar p = 0.050 — shipped, '
      + 'because the product already takes it, and recorded as a measured gain that is not proven. '
      + 'The vocabulary repair is read inside one answer file, which is the strongest form available: '
      + '32 statements had a name rewritten, 15 returned a row, 11 were then right and 1 was made '
      + 'wrong, 676 both / 1 only before / 11 only after / 340 neither over 1,028 judged, exact McNemar '
      + 'p = 0.0063, and no call was made — the pass is handed a provider that throws if called. '
      + 'The grammar repair is not read that way because it is not a second draw: it is a change '
      + 'of configuration on the same answers, paired per question over the 965 whose gold runs, 513 '
      + 'right before / 0 right only before / 26 right only after / 426 neither, discordant 2.69%, one '
      + 'sigma 0.53 points, exact McNemar p < 0.001. '
      + 'The `beforeOnly` zero is the constraint working and not luck — an answer is replaced only if '
      + 'it did not run, so the whole gain is the after-only column. The instrument itself is '
      + 'calibrated against the paper: the published zero-shot GPT-3.5 answers score 11.36% (117 of '
      + '1,030) under the same comparison, six of those 117 only after the same prefix normaliser ran '
      + 'on both sides, and 70 of the 117 answered a question whose gold returns no rows (without '
      + 'them: 47 of 1,030 = 4.56%, below the paper\'s 8% rather than above). '
      + 'Two facts about the archive bound the row. `orchestra.ttl` is zero bytes, so that graph is on '
      + 'disk and empty; and `world_1` pair 764 correlates a subquery to the outer solution with '
      + '`FILTER (?a in (?b))` inside `NOT EXISTS`, which Oxigraph re-plans once per country, so the '
      + 'statement ran 16m40s without returning on a 38,148-triple graph. A 30 s statement budget '
      + 'stops those and counts them unread rather than wrong, in a worker thread because a '
      + 'synchronous WASM query cannot be interrupted from its own thread. '
      + 'SCHEMAFORGE\'s 18 points over this row are not a deficit measured here: they are a test-split '
      + 'number from a paper, and the mechanism behind them — validating a query against a '
      + 'counterfactual schema before answering — was built and measured against this archive rather '
      + 'than assumed. It finds 72 of the 1,034 answers naming a term their graph does not hold, and '
      + 'all 72 are on the two graphs whose schema cannot be read at all: `orchestra.ttl` is zero '
      + 'bytes (40 answers, where every term is absent and the gold is blank, so the answer is scored '
      + 'correct for returning nothing) and `wta_1.ttl` is truncated at 2,228,224 bytes inside the '
      + 'published zip (32 answers, where a missing predicate may be the reader\'s gap rather than '
      + 'the query\'s error). Zero of the findings are repairable, so on this archive the gap is not a '
      + 'validator\'s. What the same replay does show is where the failures are: 254 wrong answers ran '
      + 'and returned different rows, 135 were refused for an aggregate without GROUP BY, 66 put a '
      + 'subquery inside an expression, 27 ran and returned nothing, 5 were other syntax — and 201 of '
      + 'the 487 never ran at all, which is a different population from the ones that answered '
      + 'wrongly. Adding the clause the specification already requires to the 135 makes all of them '
      + 'run and 46 return the gold\'s rows, for zero tokens. Sent through the pass that ships, 136 '
      + 'answers were made runnable that way and 40 more by one call carrying the engine\'s own '
      + 'sentence, 36 repairs did not run either and kept the original answer: 481 → 556, +75 for 76 '
      + 'calls and ¥0.11. The 69 unread are not repairable by any of it — they are the graph `wta_1`, '
      + 'truncated at 2,228,224 bytes inside the published zip. '
  },
];

/** The leaderboards the plan commits to. A row removed from `BENCHMARKS` fails the gate. */
export const REQUIRED: readonly string[] = [
  'wikisql',
  'spider-dev',
  'bird-mini-dev',
  'bird-dev',
  'bird-dev-rves',
  'text2vis',
  'text2vis-render',
  'nvbench2',
  'viscodebench',
  'cypherbench',
  'spider4sparql',
];

/**
 * What "nothing changed" looks like when it is measured on a corpus.
 *
 * Every delta in this repository is quoted against the split's *binomial* resolution — one draw of
 * 1,532 questions has a standard error of about 0.3pp — and that number has been wrong in a way
 * nobody could see, because it assumes the corpus is a single drawing and the model is a function.
 * It is neither. Two dispatches of the same arm over the same 1,532 questions, with the same prompt
 * and the same temperature, produced two different corpora: 66 questions changed verdict, 37 one way
 * and 29 the other, for a net of 8.
 *
 * That is the number a delta has to beat. It is also the reason this table carries a noise row
 * rather than a sentence: `1.17pp` is inside two standard deviations of a treatment that does
 * nothing, so a reading quoted at 0.3pp resolution would call a null result a win, and the only
 * thing that has ever caught this class of error here is arithmetic that runs.
 *
 * One row per corpus, and it is the *pair* that is the reading: a single run cannot be its own
 * replicate, and a replicate whose two ids are the same id is a copy.
 */
export interface NoiseFloor {
  readonly corpus: string;
  readonly arm: string;
  /** The two dispatches compared, in the order `net` subtracts them. */
  readonly runs: readonly [string, string];
  /**
   * The two arms, when the pair is two draws *inside one dispatch* rather than two dispatches.
   *
   * A replicate is one of exactly two things: the same arm run twice, or two copies of one arm in
   * one run (the runner's A/A control, which writes the copy as `<arm>#2`). Both are pairs and
   * neither is the other, so the fields are exclusive: `runs` differ and `arms` is absent, or `runs`
   * are equal and `arms` differ. A row carrying both is a row whose author has not decided what was
   * compared — and a floor nobody can describe is the one number in this file nobody re-derives.
   */
  readonly arms?: readonly [string, string];
  readonly cases: number;
  /** Questions whose verdict differed between the two runs. */
  readonly flipped: number;
  /** First run minus second, in cases. */
  readonly net: number;
}

/** The measured floors. One row per corpus, added when a replicate exists — never estimated. */
export const NOISE_FLOORS: readonly NoiseFloor[] = [
  {
    corpus: 'BIRD dev',
    arm: 'macsql-prompt',
    runs: ['44991167518', '45678159001'],
    cases: 1532,
    flipped: 66,
    net: 8,
  },
  // The second row exists because the first one's ruler does not transfer: a floor is a count on a
  // corpus, so a 496-question split has a wider one, and every Mini-Dev delta in this file was being
  // read at the dev split's 1.06pp. Two copies of the arm inside one dispatch (run `45971584162`,
  // `macsql-prompt` and `macsql-prompt#2`) flipped 24 questions of 496 — 4.84%, near the dev split's
  // 4.31% as a *share* and nearly twice it in points, because the denominator is a third the size.
  {
    corpus: 'BIRD Mini-Dev',
    arm: 'macsql-prompt',
    runs: ['45971584162', '45971584162'],
    arms: ['macsql-prompt', 'macsql-prompt#2'],
    cases: 496,
    flipped: 24,
    net: 2,
  },
  // The third row is the first one that is not Text2SQL, and it is here because a floor is a
  // property of the model, not of the task: the same model, prompted one call a question over
  // Spider4SPARQL's 966 scorable questions, flipped 41 of them (4.24%) between two dispatches of the
  // same commit. Three corpora, three sizes, the same share: 4.31% (1,532), 4.84% (496), 4.24% (966).
  // What differs is the points, and by a factor of three, because 4.24% of 966 is 4.24pp and 4.84%
  // of 496 is 4.84pp — which is the whole argument for quoting a floor per corpus rather than
  // transferring a ruler.
  {
    corpus: 'Spider4SPARQL dev',
    arm: 'sparql-arm@2',
    runs: ['48812601596', '48816007403'],
    cases: 966,
    flipped: 41,
    net: -5,
  },
];

/**
 * Why a floor's arithmetic cannot be what it says.
 *
 * A flip count and a net are not independent numbers: `won + lost` is the flips and `won - lost` is
 * the net, so the two must share parity and the flips must bound the net. A row that violates that
 * is a transcription, and a transcription of a noise floor is worse than no floor at all — it would
 * be the one number in this file nobody re-derives.
 */
export function noiseProblems(floors: readonly NoiseFloor[]): string[] {
  const problems: string[] = [];
  for (const floor of floors) {
    if (floor.cases <= 0) problems.push(`NOISE: ${floor.corpus} has ${String(floor.cases)} questions, so no share can be read from it`);
    const sameRun = floor.runs[0] === floor.runs[1];
    const sameArm = floor.arms === undefined || floor.arms[0] === floor.arms[1];
    if (sameRun && sameArm) {
      problems.push(`NOISE: ${floor.corpus} names run ${floor.runs[0]} twice, which compares a dispatch with itself`);
    } else if (!sameRun && floor.arms !== undefined) {
      problems.push(
        `NOISE: ${floor.corpus} names two dispatches (${floor.runs[0]}, ${floor.runs[1]}) and two arm ids (${floor.arms[0]}, ${floor.arms[1]}); a pair is one or the other`,
      );
    }
    if (floor.flipped < 0 || floor.flipped > floor.cases) {
      problems.push(`NOISE: ${floor.corpus} flips ${String(floor.flipped)} of ${String(floor.cases)} questions, which is not a count of them`);
    }
    const bound = Math.abs(floor.net);
    if (bound > floor.flipped) {
      problems.push(`NOISE: ${floor.corpus} nets ${String(floor.net)} on ${String(floor.flipped)} flips, and a net cannot exceed the flips that produced it`);
    } else if ((floor.flipped - bound) % 2 !== 0) {
      problems.push(
        `NOISE: ${floor.corpus} flips ${String(floor.flipped)} and nets ${String(floor.net)}, which no pair of counts can satisfy: won + lost is the flips and won - lost is the net`,
      );
    }
  }
  return problems;
}

/**
 * The floor, as the line a document quotes.
 *
 * Two numbers, because they answer two questions: the share of the corpus that is not deterministic
 * (how much of the split is draw), and one standard deviation of a net difference (how large a delta
 * has to be before it is a reading). The second is `sqrt(flipped)/cases` — the net of a paired count
 * has that spread under the null, whatever the treatment was.
 */
export function noiseLines(floors: readonly NoiseFloor[]): string[] {
  const lines: string[] = [];
  for (const floor of floors) {
    const share = (floor.flipped / floor.cases) * 100;
    const sd = (Math.sqrt(floor.flipped) / floor.cases) * 100;
    const pair =
      floor.arms === undefined
        ? `between ${floor.runs[0]} and ${floor.runs[1]}`
        : `between ${floor.arms[0]} and ${floor.arms[1]}, two copies inside run ${floor.runs[0]}`;
    lines.push(
      `NOISE ${floor.corpus} · ${floor.arm}: ${String(floor.flipped)} of ${String(floor.cases)} questions changed verdict ${pair}`
        + ` (${share.toFixed(2)}%), net ${floor.net >= 0 ? '+' : ''}${String(floor.net)} (${((floor.net / floor.cases) * 100).toFixed(2)}pp)`
        + `, one sigma ${sd.toFixed(2)}pp — a delta below ${(2 * sd).toFixed(2)}pp is two draws of one arm`,
    );
  }
  return lines;
}

/** How a `read` function gets a file's text. Injected so the gate is testable without disk. */
export type Reader = (file: string) => unknown;

/**
 * The number a reading cites, or `undefined` when the path does not resolve to one.
 *
 * `#key=value` is the one piece of syntax beyond plain descent: an artifact's arm rows are an array,
 * and an arm is identified by its `arm` field rather than by its position, which changes whenever a
 * dispatch asks for a different set of arms.
 */
export function resolveReading(reading: Reading, read: Reader): number | undefined {
  let cursor: unknown;
  try {
    cursor = read(reading.file);
  } catch {
    return undefined;
  }
  for (const step of reading.path) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    const selector = /^#([^=]+)=(.+)$/.exec(step);
    if (selector !== null) {
      if (!Array.isArray(cursor)) return undefined;
      const [, key, wanted] = selector;
      cursor = (cursor as Record<string, unknown>[]).find((row) => String(row[key as string]) === wanted);
      continue;
    }
    if (Array.isArray(cursor)) {
      const index = Number(step);
      if (!Number.isInteger(index)) return undefined;
      cursor = cursor[index];
      continue;
    }
    cursor = (cursor as Record<string, unknown>)[step];
  }
  return typeof cursor === 'number' && Number.isFinite(cursor) ? cursor : undefined;
}

const RIVAL_URL = /^https?:\/\/\S+$/;
const RIVAL_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Today in UTC, the calendar a claim is dated on. Extracted so the gate reads one clock. */
function TODAY_UTC(): string {
  return new Date().toISOString().slice(0, 10);
}
/**
 * Numbers that are known to be on a *different* split from the one a Spider dev row would quote.
 *
 * DAIL-SQL's paper prints four columns — Dev EM 70.0, Dev EX 83.1, Test EM 66.5, Test EX 86.2 — and
 * an earlier draft of the comparison column filed 66.5 as a dev EM. The number was real and the
 * split was wrong, which is the least visible kind of error a leaderboard table can carry. Keeping
 * the test-only values here means the same transcription is refused rather than re-explained.
 */
const TEST_ONLY_SPIDER_EM = new Set([66.5, 86.2, 86.6]);

/** Every problem with the comparison column. An empty array means every row has a checkable rival. */
export function rivalProblems(rows: readonly Benchmark[], today: string): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) continue; // duplicate ids are the coverage check's problem, not this one's
    seen.add(row.id);
    if (!REQUIRED.includes(row.id)) continue;
    const rival = row.rival;
    if (rival === undefined) {
      issues.push(`${row.id}: no rival — the comparison is still prose`);
      continue;
    }
    if (!RIVAL_AVAILABILITY.includes(rival.availability)) {
      issues.push(`${row.id}: availability "${String(rival.availability)}" is not one of ${RIVAL_AVAILABILITY.join(', ')}`);
    }
    if (rival.system.trim().length === 0) issues.push(`${row.id}: rival names no system`);
    if (rival.split.trim().length === 0) issues.push(`${row.id}: rival names no split`);
    if (rival.metric.trim().length === 0) issues.push(`${row.id}: rival names no metric`);
    if (rival.conditions.trim().length === 0) issues.push(`${row.id}: rival names no conditions`);
    if (rival.model.trim().length === 0) issues.push(`${row.id}: rival names no model`);
    if (rival.note.trim().length === 0) issues.push(`${row.id}: rival gives no note`);
    if (!RIVAL_URL.test(rival.evidence)) issues.push(`${row.id}: rival evidence "${rival.evidence}" is not a URL`);
    if (!RIVAL_DATE.test(rival.checkedAt)) {
      issues.push(`${row.id}: rival checkedAt "${rival.checkedAt}" is not YYYY-MM-DD`);
    } else if (rival.checkedAt > today) {
      issues.push(`${row.id}: rival checkedAt ${rival.checkedAt} is after today (${today}), so nothing was read`);
    }
    if (rival.availability === 'none') {
      if (rival.score !== null) issues.push(`${row.id}: none declared but score is ${String(rival.score)} — score must be null`);
    } else if (rival.score === null || !Number.isFinite(rival.score) || rival.score < 0 || rival.score > 100) {
      issues.push(`${row.id}: rival score ${String(rival.score)} is not a percentage — score must be a number`);
    }
    // The bug this column exists to prevent: a test-split number published under a dev heading.
    if (row.id === 'spider-dev' && rival.score !== null && TEST_ONLY_SPIDER_EM.has(rival.score)
        && /dev/i.test(rival.split) && /dev/i.test(rival.metric)) {
      issues.push(`${row.id}: rival score ${String(rival.score)} is a test-only EM filed under dev — use the dev EM`);
    }
  }
  return issues;
}

/** Everything wrong with a row set. An empty array is the only passing answer. */
export function checkCoverage(rows: readonly Benchmark[], read: Reader): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) issues.push(`${row.id}: duplicate id`);
    seen.add(row.id);
    if (row.metrics.length === 0) issues.push(`${row.id}: names no metric`);
    for (const metric of row.awaiting ?? []) {
      if (row.metrics.includes(metric)) {
        issues.push(`${row.id}: ${metric} is both measured and awaited, so one of the two is wrong`);
      }
    }
    for (const column of row.also ?? []) {
      // One metric, one cell. A column that repeats the headline metric, or one that is also
      // declared unmeasured, is a table that says two things about the same cell.
      const clashes = row.metrics.includes(column.metric) || (row.awaiting ?? []).includes(column.metric);
      if (clashes) issues.push(`${row.id}: ${column.metric} has a value and a status at once`);
      const value = resolveReading(column.reading, read);
      if (value === undefined) {
        issues.push(`${row.id}: ${column.metric} reads no number at ${column.reading.file} ${column.reading.path.join('.')}`);
      }
    }
    if (row.status === 'measured' || row.status === 'partial') {
      if (row.reading === undefined) {
        issues.push(`${row.id}: ${row.status} with no reading to check`);
        continue;
      }
      const value = resolveReading(row.reading, read);
      if (value === undefined) {
        issues.push(`${row.id}: reads no number at ${row.reading.file} ${row.reading.path.join('.')}`);
        continue;
      }
      if (row.reading.unit !== 'count' && (value < 0 || value > 100)) {
        issues.push(`${row.id}: ${value} is not a percentage`);
      }
    } else {
      if (row.reading !== undefined) issues.push(`${row.id}: ${row.status} but cites a reading`);
      if (row.gap.trim().length < 60) issues.push(`${row.id}: ${row.status} with no reason a reader can act on`);
    }
    // The denominator, in both directions. A full reading that also claims to be a subset is a row
    // whose two sentences disagree; a subset reading that does not name its size is the shape that
    // put 63.67% beside 62.34% as though they were ordered.
    if (row.status === 'partial') {
      const narrowed = row.narrowed;
      if (narrowed === undefined) {
        issues.push(`${row.id}: partial with no denominator, so a reader cannot tell what the number is about`);
      } else if (!(narrowed.scored > 0) || !(narrowed.of > 0)) {
        issues.push(`${row.id}: ${narrowed.scored} of ${narrowed.of} is not a denominator`);
      } else if (narrowed.scored >= narrowed.of) {
        issues.push(`${row.id}: ${narrowed.scored} of ${narrowed.of} is the whole split, which is what measured means`);
      } else if (narrowed.why.trim().length < 40) {
        issues.push(`${row.id}: narrowed to ${narrowed.scored} of ${narrowed.of} with no reason a reader can act on`);
      }
    } else if (row.narrowed !== undefined) {
      issues.push(`${row.id}: ${row.status} but names a narrower denominator`);
    }
  }
  for (const id of REQUIRED) if (!seen.has(id)) issues.push(`${id}: required leaderboard is missing`);
  return issues;
}

/**
 * Which kind of number a line printed.
 *
 * A log line is what a reader quotes into a document, and the number on it means three different
 * things: a `run` is an observation, a `floor` is the minimum a rerun may land on, a `census`/`count`
 * is a tally. `bird-mini-dev` cites the floor (56) while a run of the same split reads 56.6, and
 * printing either without the word that says which is which is how the two get confused. `bird-dev`
 * used to be the other example — a floor of 62.5 beside a reading of 62.34 — and it is a run now,
 * because the row that answers "what does this project score on this leaderboard" may not be a
 * threshold on an arm the product does not send.
 */
/**
 * The number as a line should show it.
 *
 * A ratio read out of a ledger is a float — `0.8815770186002498` — and a log line that prints it is
 * quoting the representation rather than the measurement. Four places keeps what the column is for
 * (0.8816 against 0.8814 is a different run) and drops the rest; an integer stays an integer, so a
 * count never grows a decimal point. This was masked until round 347: the gate's test read its
 * numbers from a hand-written fixture that had already rounded them, so the table's own output was
 * never the thing asserted.
 */
export function formatValue(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
}

function qualifier(reading: Reading): string {
  if (reading.kind === 'floor') return ' (floor)';
  if (reading.kind === 'census' || reading.unit === 'count') return ' (count)';
  return '';
}

/** The table, as the lines a workflow log prints and a document quotes. */
export function describeCoverage(rows: readonly Benchmark[], read: Reader): string[] {
  const lines: string[] = [];
  for (const domain of DOMAINS) {
    for (const row of rows.filter((entry) => entry.domain === domain)) {
      const reading = row.reading;
      const value = reading === undefined ? undefined : resolveReading(reading, read);
      // A partial reading carries its denominator on the line, because the line is what gets quoted:
      // "56.56% R-VES" and "56.56% R-VES over 600 of 1,532 questions" are different claims, and only
      // the second one is true.
      const denominator = row.narrowed === undefined ? '' : ` (${row.narrowed.scored} of ${row.narrowed.of})`;
      const shown = reading === undefined || value === undefined ? '—' : `${formatValue(value)}${qualifier(reading)}${denominator}`;
      const pending = row.awaiting === undefined || row.awaiting.length === 0
        ? ''
        : ` (${row.awaiting.join('/')} instrumented, no number yet)`;
      const columns = (row.also ?? [])
        .map((column) => {
          const resolved = resolveReading(column.reading, read);
          return `${column.metric} = ${resolved === undefined ? '—' : formatValue(resolved)}`;
        })
        .join(', ');
      const beside = columns === '' ? '' : `, ${columns}`;
      lines.push(`COVERAGE ${domain} ${row.id}: ${row.status}, ${row.metrics.join('/')} = ${shown}${beside}${pending}`);
    }
  }
  return lines;
}

/** Run the gate. `--require` is the default; the flag exists so the workflow reads as a check. */
export async function main(
  argv: readonly string[] = [],
  read: Reader = (file) => JSON.parse(readFileSync(file, 'utf8')) as unknown,
  log: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const quiet = argv.includes('--quiet');
  if (!quiet) for (const line of describeCoverage(BENCHMARKS, read)) log(line);
  // Printed before the verdict, because it is the scale every delta above is read on: a table of
  // numbers without its resolution is the state this file was written to end.
  if (!quiet) for (const line of noiseLines(NOISE_FLOORS)) log(line);
  const issues = [...checkCoverage(BENCHMARKS, read), ...rivalProblems(BENCHMARKS, TODAY_UTC()), ...noiseProblems(NOISE_FLOORS)];
  for (const issue of issues) log(`COVERAGE: ${issue}`);
  const measured = BENCHMARKS.filter((row) => row.status === 'measured').length;
  const partial = BENCHMARKS.filter((row) => row.status === 'partial').length;
  const withRival = BENCHMARKS.filter((row) => row.rival !== undefined).length;
  log(`COVERAGE: ${measured} of ${BENCHMARKS.length} leaderboards carry a number over the leaderboard's `
    + `own denominator, ${partial} more over a narrower one; `
    + `${REQUIRED.filter((id) => !BENCHMARKS.some((row) => row.id === id)).length} required rows missing, `
    + `${withRival} of ${BENCHMARKS.length} carry a structured rival`);
  return issues.length === 0 ? 0 : 1;
}

/**
 * The workflow's way in: print the table, refuse a row that claims what the repository cannot show.
 *
 * Written with the same guard as the other instruments so that importing this file in a test cannot
 * start a check, and running it cannot be forgotten.
 */
export async function entryCoverage(
  argv1: string | undefined,
  moduleUrl: string,
  log: (line: string) => void,
  argv: readonly string[] = [],
): Promise<number | undefined> {
  if (!isEntry(argv1, moduleUrl)) return undefined;
  return main(argv, undefined, log);
}

void entryCoverage(process.argv[1], import.meta.url, (line) => process.stdout.write(`${line}\n`),
  process.argv.slice(2)).then((code) => {
  if (code !== undefined) process.exitCode = code;
});
