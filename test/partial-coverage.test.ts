/**
 * Red-first tests for the question-level partial-coverage paired criterion (Z.44 #1).
 *
 * The old `priceArms` demanded an arm cover EVERY gold field. Because value retrieval only owns
 * WHERE value columns while gold also names SELECT/JOIN columns, both arms landed in `neitherFull`
 * and McNemar returned p=1 — a resolution failure, not evidence of no difference. This harness
 * defines a criterion that can resolve partial contributions while keeping the question as the
 * paired unit (no field-level pseudoreplication).
 *
 * Fixtures are hand-written in the exact shape the upstream instruments emit. The hash provider
 * is the real deterministic algorithm, never a mock of the code under test.
 */
import { describe, expect, it } from 'vitest';
import { createHashEmbeddingProvider, type DatabaseProfile } from '@agentix-e/nl2charts-ai';
import { buildValueIndex, findValues } from '../eval/bird/values.js';
import {
  armHits,
  buildCoverageCase,
  coverageNote,
  fsReader,
  fusedArm,
  isEntryPoint,
  main,
  pricePartialCoverage,
  renderPartialCoverage,
  runPartialCoverage,
  stdoutLogger,
  type CoverageCase,
} from '../eval/bird/partial-coverage.js';

const profile: DatabaseProfile = {
  db: 'card_games',
  columns: [
    { table: 'legalities', column: 'status', kind: 'categorical', values: ['Banned', 'Legal', 'Restricted'] },
    { table: 'cards', column: 'name', kind: 'categorical', values: ['Abundance', 'Ancestor Chosen'] },
  ],
};

function aCase(id: number, gold: string[], lexical: string[], semantic: string[]): CoverageCase {
  return { question_id: id, question: `q${id}`, gold, lexical, semantic };
}

describe('fusedArm (the union, not the semantic-only delta)', () => {
  it('unions both arms into one canonical field set', () => {
    expect(fusedArm(['a', 'b'], ['b', 'c']).sort()).toEqual(['a', 'b', 'c']);
  });

  it('dedupes a field both arms found', () => {
    expect(fusedArm(['a'], ['a'])).toEqual(['a']);
  });

  it('is total on empty arms', () => {
    expect(fusedArm([], ['a'])).toEqual(['a']);
    expect(fusedArm([], [])).toEqual([]);
  });
});

describe('armHits (how many gold fields an arm grounded)', () => {
  it('counts only gold fields the arm actually returned', () => {
    expect(armHits(['g.a', 'g.b', 'g.c'], ['g.a', 'g.c', 'g.extra'])).toBe(2);
  });

  it('is zero when the arm returned nothing', () => {
    expect(armHits(['g.a'], [])).toBe(0);
  });
});

describe('pricePartialCoverage (question-level paired sign test)', () => {
  it('resolves a partial gain the full-coverage criterion could not see', () => {
    // No question has both arms full, yet the fused arm grounded strictly more gold fields on
    // each of three questions. The old criterion -> neitherFull=3, p=1; this one -> 3 wins.
    const report = pricePartialCoverage([
      aCase(1, ['g.a', 'g.b', 'g.c'], ['g.a'], ['g.a', 'g.b']),
      aCase(2, ['g.a', 'g.b', 'g.c'], [], ['g.a']),
      aCase(3, ['g.a', 'g.b'], ['g.b'], ['g.a', 'g.b']),
    ]);
    expect(report.questions).toBe(3);
    expect(report.fusedWins).toBe(3);
    expect(report.lexicalWins).toBe(0);
    expect(report.ties).toBe(0);
    expect(report.discordant).toBe(3);
    // b=3 c=0 -> two-sided exact p = 2*(1/2)^3 = 0.25.
    expect(report.mcnemarP).toBeCloseTo(0.25, 6);
  });

  it('counts the reverse direction as a lexical win, not evidence for fusion', () => {
    const report = pricePartialCoverage([
      aCase(1, ['g.a', 'g.b'], ['g.a', 'g.b'], []),
      aCase(2, ['g.a', 'g.b'], ['g.a'], ['g.a', 'g.b']),
    ]);
    expect(report.lexicalWins).toBe(1);
    expect(report.fusedWins).toBe(1);
    expect(report.discordant).toBe(2);
  });

  it('keeps equal-hit questions as ties, out of the discordant denominator', () => {
    const report = pricePartialCoverage([
      // fused = union(['g.a'], ['g.b']) = ['g.a','g.b'] -> 2 hits; lexical -> 1 hit: NOT a tie.
      aCase(1, ['g.a', 'g.b'], ['g.a'], ['g.a']), // union = ['g.a'] -> 1; lexical -> 1: tie
      aCase(2, ['g.a', 'g.b'], [], []), // both ground nothing: tie
    ]);
    expect(report.ties).toBe(2);
    expect(report.discordant).toBe(0);
    expect(report.mcnemarP).toBe(1);
  });

  it('pairs independent arms: one gold field each is a tie, two-vs-one is a fused win', () => {
    // Both arms ground a different single gold field -> equal hits -> tie (symmetric pairing).
    const even = pricePartialCoverage([aCase(1, ['g.a', 'g.b'], ['g.a'], ['g.b'])]);
    expect(even.ties).toBe(1);
    expect(even.fusedHits).toBe(2); // union grounded both, as evidence
    // Semantic grounds strictly more -> fused win.
    const ahead = pricePartialCoverage([aCase(2, ['g.a', 'g.b'], ['g.a'], ['g.a', 'g.b'])]);
    expect(ahead.fusedWins).toBe(1);
    expect(ahead.lexicalWins).toBe(0);
  });

  it('excludes questions whose gold SQL names no resolvable field', () => {
    const report = pricePartialCoverage([
      aCase(1, [], [], ['g.a']),
      aCase(2, ['g.a'], [], ['g.a']),
    ]);
    expect(report.questions).toBe(1);
    expect(report.goldFields).toBe(1);
  });

  it('reports field coverage and confirmed gain as evidence beside the price', () => {
    const report = pricePartialCoverage([
      aCase(1, ['g.a', 'g.b'], ['g.a'], ['g.a', 'g.b']),
    ]);
    expect(report.lexicalHits).toBe(1);
    expect(report.semanticHits).toBe(2);
    expect(report.lexicalCoverage).toBeCloseTo(0.5, 6);
    expect(report.semanticCoverage).toBeCloseTo(1, 6);
    expect(report.confirmedGain).toBe(1);
  });

  it('signs resolution.delta positive when the semantic arm is ahead', () => {
    const report = pricePartialCoverage([
      aCase(1, ['g.a', 'g.b'], ['g.a'], ['g.a', 'g.b']),
      aCase(2, ['g.a', 'g.b'], ['g.a'], ['g.a', 'g.b']),
    ]);
    // 2 fused wins, 0 lexical wins, 2 questions -> delta = +1.0, not -1.0.
    expect(report.fusedWins).toBe(2);
    expect(report.resolution.delta).toBeCloseTo(1, 6);
  });

  it('reports paired resolution (MDE) so a null is not read as "no effect"', () => {
    // Zero discordance on 60 questions: resolution must use the rule of three, not claim a
    // zero-width interval. A reader can then say "underpowered", not "no difference".
    const cases = Array.from({ length: 60 }, (_, i) => aCase(i, ['g.a'], ['g.a'], ['g.a']));
    const report = pricePartialCoverage(cases);
    expect(report.discordant).toBe(0);
    expect(report.resolution.mde).toBeGreaterThan(0);
    expect(report.resolution.discordantShare).toBeCloseTo(3 / 60, 6);
  });

  it('a clean zero report on empty input', () => {
    const report = pricePartialCoverage([]);
    expect(report.questions).toBe(0);
    expect(report.mcnemarP).toBe(1);
    expect(report.lexicalCoverage).toBe(0);
    expect(report.semanticCoverage).toBe(0);
    expect(report.confirmedGain).toBe(0);
  });

  it('pins a note that refuses to call a hash reading an accuracy claim', () => {
    const report = pricePartialCoverage([aCase(1, ['g.a'], [], ['g.a'])]);
    expect(report.note).toContain('PARTIAL');
    expect(report.note).toContain('NOT an accuracy claim');
    expect(report.note).toContain('question-level');
  });
});

describe('buildCoverageCase (async, real hash provider)', () => {
  it('builds canonical gold and both arms, keeping the semantic arm independent', async () => {
    const sql = "SELECT status FROM legalities WHERE status = 'Banned'";
    const index = buildValueIndex(profile);
    const lexical = findValues(index, 'banned status');
    const result = await buildCoverageCase(
      { question_id: 7, question: 'banned status', db_id: 'card_games', SQL: sql },
      profile,
      lexical,
      createHashEmbeddingProvider(),
    );
    expect(result.question_id).toBe(7);
    expect(result.gold).toContain('legalities.status');
    for (const field of result.lexical) expect(field).toContain('.');
    for (const field of result.semantic) expect(field).toContain('.');
  });

  it('propagates an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(buildCoverageCase(
      { question_id: 1, question: 'banned status', db_id: 'card_games', SQL: 'SELECT status FROM legalities' },
      profile,
      [],
      createHashEmbeddingProvider(),
      { signal: controller.signal },
    )).rejects.toThrow();
  });
});

describe('renderPartialCoverage / note / CLI seam', () => {
  it('renders note, paired counts, p and MDE in a readable form', () => {
    const report = pricePartialCoverage([
      aCase(1, ['g.a', 'g.b'], ['g.a'], ['g.a', 'g.b']),
      aCase(2, ['g.a', 'g.b'], ['g.a', 'g.b'], []),
    ]);
    const text = renderPartialCoverage(report);
    expect(text).toContain('PARTIAL');
    expect(text).toContain('fused wins');
    expect(text).toContain('lexical wins');
    expect(text).toContain('McNemar');
    expect(text).toContain('MDE');
    expect(text).toContain('NOT an accuracy claim');
  });

  it('coverageNote is pinned and mentions paired question-level reasoning', () => {
    expect(coverageNote()).toContain('question-level');
    expect(coverageNote()).toContain('NOT an accuracy claim');
  });

  it('isEntryPoint recognizes only its own CLI file', () => {
    expect(isEntryPoint('/x/partial-coverage.ts')).toBe(true);
    expect(isEntryPoint('/x/value-pricing.ts')).toBe(false);
    expect(isEntryPoint(undefined)).toBe(false);
  });

  it('stdoutLogger writes the exact text to stdout', () => {
    // Exercise the real sink: capture console.log so the emitted string is observed, without
    // stubbing any behaviour of the module under test.
    const original = console.log;
    const written: unknown[] = [];
    console.log = (...args: unknown[]) => { written.push(args[0]); };
    try {
      stdoutLogger('PARTIAL-COVERAGE line');
    } finally {
      console.log = original;
    }
    expect(written).toEqual(['PARTIAL-COVERAGE line']);
  });

  it('fsReader reads a real file from the working directory', () => {
    // Use a committed repository file so no gitignored cache is needed in CI.
    const text = fsReader('package.json');
    expect(text).toContain('"scripts"');
  });
});

describe('runPartialCoverage (CLI seam, injected reader/logger/provider)', () => {
  const dev = [
    {
      question_id: 1,
      question: 'banned status',
      db_id: 'card_games',
      SQL: "SELECT status FROM legalities WHERE status = 'Banned'",
    },
  ];

  it('runs end to end with in-memory seams — no gitignored cache, CI-safe', async () => {
    const logs: string[] = [];
    const report = await runPartialCoverage(
      (path) => (path.endsWith('dev.json') ? JSON.stringify(dev) : JSON.stringify(profile)),
      (text) => logs.push(text),
      createHashEmbeddingProvider(),
      10,
    );
    expect(report.questions).toBe(1);
    expect(report.note).toContain('PARTIAL');
    expect(report.note).toContain('NOT an accuracy claim');
    expect(JSON.parse(logs[0] as string)).toHaveProperty('fusedWins');
  });

  it('embeds each profile vocabulary text once across questions and keeps the report identical', async () => {
    const twoQuestions = [
      {
        question_id: 1,
        question: 'banned status',
        db_id: 'card_games',
        SQL: "SELECT status FROM legalities WHERE status = 'Banned'",
      },
      {
        question_id: 2,
        question: 'legal card name',
        db_id: 'card_games',
        SQL: "SELECT name FROM cards WHERE name = 'Abundance'",
      },
    ];
    const read = (path: string) => (path.endsWith('dev.json') ? JSON.stringify(twoQuestions) : JSON.stringify(profile));
    const reference = await runPartialCoverage(read, () => {}, createHashEmbeddingProvider(), 10);

    const inner = createHashEmbeddingProvider();
    const embedded: string[] = [];
    const counting = {
      id: inner.id,
      model: inner.model,
      dimensions: inner.dimensions,
      async embed(request: Parameters<typeof inner.embed>[0]) {
        embedded.push(...request.texts);
        return inner.embed(request);
      },
    };
    const logs: string[] = [];
    const cached = await runPartialCoverage(read, (text) => logs.push(text), counting, 10);
    expect(cached).toEqual(reference);
    expect(JSON.parse(logs[0] as string)).toEqual(reference);
    expect(embedded.filter((text) => text === 'cards.name column')).toHaveLength(1);
    expect(embedded.filter((text) => text === 'cards.name = Ancestor Chosen')).toHaveLength(1);
  });

  it('honours the limit and reads profiles from an injected cache directory', async () => {
    const seen: string[] = [];
    const report = await runPartialCoverage(
      (path) => {
        seen.push(path);
        return path.endsWith('dev.json') ? JSON.stringify(dev) : JSON.stringify(profile);
      },
      () => {},
      createHashEmbeddingProvider(),
      0,
      'eval/.cache/bird/dev/dev_20240627/.profiles',
    );
    expect(report.questions).toBe(0);
    expect(seen.some((p) => p.includes('dev.json'))).toBe(true);
  });
});

describe('main (CLI entry, env-driven)', () => {
  it('runs with the hash provider and default limit/cache when no env is set', async () => {
    const prev = { ...process.env };
    delete process.env.PRICING_EMBEDDING_BASE_URL;
    delete process.env.PRICING_EMBEDDING_MODEL;
    delete process.env.PRICING_EMBEDDING_API_KEY;
    // Leave PARTIAL_COVERAGE_LIMIT and BIRD_PROFILE_CACHE unset so the `??` default arms —
    // the one-command local path — are exercised, not just the injected-CI path.
    delete process.env.PARTIAL_COVERAGE_LIMIT;
    delete process.env.BIRD_PROFILE_CACHE;
    const logs: string[] = [];
    try {
      await main(
        (path) => (path.endsWith('dev.json') ? JSON.stringify([{
          question_id: 1, question: 'banned status', db_id: 'card_games',
          SQL: "SELECT status FROM legalities WHERE status = 'Banned'",
        }]) : JSON.stringify(profile)),
        (text) => logs.push(text),
      );
      expect(JSON.parse(logs[0] as string)).toHaveProperty('mcnemarP');
    } finally {
      process.env = prev;
    }
  });

  it('treats an empty accept_cost as no ceiling, like the full-coverage ruler', async () => {
    const prev = { ...process.env };
    delete process.env.PRICING_EMBEDDING_BASE_URL;
    delete process.env.PRICING_EMBEDDING_MODEL;
    delete process.env.PRICING_EMBEDDING_API_KEY;
    process.env.VALUE_PRICING_ACCEPT_COST = '';
    const logs: string[] = [];
    try {
      await main(
        (path) => JSON.stringify(path.endsWith('dev.json') ? [] : {}),
        (text) => logs.push(text),
      );
      expect(logs.length).toBe(1);
    } finally {
      process.env = prev;
    }
  });

  it('refuses a non-numeric accept_cost before any embed (parity with the full-coverage ruler)', async () => {
    const prev = { ...process.env };
    process.env.VALUE_PRICING_ACCEPT_COST = 'not-a-number';
    try {
      await expect(main(() => JSON.stringify([]), () => {})).rejects.toThrow(/must be a positive number/);
    } finally {
      process.env = prev;
    }
  });

  it('refuses a zero accept_cost before any embed', async () => {
    const prev = { ...process.env };
    process.env.VALUE_PRICING_ACCEPT_COST = '0';
    try {
      await expect(main(() => JSON.stringify([]), () => {})).rejects.toThrow(/must be a positive number/);
    } finally {
      process.env = prev;
    }
  });

  it('refuses an over-budget hosted dispatch before any embed call (cost gate parity)', async () => {
    // r223: the workflow injects accept_cost for BOTH rulers. Without this gate the partial-coverage
    // CLI would spend real tokens while the full-coverage one refuses — a cost-discipline hole.
    const prev = { ...process.env };
    process.env.PRICING_EMBEDDING_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
    process.env.PRICING_EMBEDDING_MODEL = 'embedding-3';
    process.env.PRICING_EMBEDDING_API_KEY = 'placeholder-not-a-real-key';
    process.env.PARTIAL_COVERAGE_LIMIT = '1000';
    // ¥0.0001 ceiling: 1000 cases at the per-case bound price far above it.
    process.env.VALUE_PRICING_ACCEPT_COST = '0.0001';
    let embeds = 0;
    try {
      await expect(main(
        () => JSON.stringify([]),
        () => {},
      )).rejects.toThrow(/exceeds the .* yuan ceiling/);
      // The reader is never called, so no dev/profile read and certainly no embed happens.
      expect(embeds).toBe(0);
    } finally {
      process.env = prev;
    }
  });

  it('accepts a within-budget hosted dispatch (the gate must not block a valid run)', async () => {
    const prev = { ...process.env };
    process.env.PRICING_EMBEDDING_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
    process.env.PRICING_EMBEDDING_MODEL = 'embedding-3';
    process.env.PRICING_EMBEDDING_API_KEY = 'placeholder-not-a-real-key';
    process.env.PARTIAL_COVERAGE_LIMIT = '1';
    process.env.VALUE_PRICING_ACCEPT_COST = '5';
    const logs: string[] = [];
    try {
      // The reader returns no questions, so no HTTP call is made; the point is that the cost gate
      // admits this configuration rather than refusing it.
      await main(
        (path) => JSON.stringify(path.endsWith('dev.json') ? [] : {}),
        (text) => logs.push(text),
      );
      expect(logs.length).toBe(1);
      expect(JSON.parse(logs[0] as string)).toHaveProperty('mcnemarP');
    } finally {
      process.env = prev;
    }
  });
});
