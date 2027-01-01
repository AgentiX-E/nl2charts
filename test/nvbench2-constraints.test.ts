import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CANDIDATES,
  CANDIDATE_IDS,
  draftShapeOf,
  main,
  questionColumn,
  surveyArtifact,
  surveyCandidate,
} from '../eval/nvbench2/constraints.js';
import type { FieldTypes } from '../eval/nvbench2/judge.js';

const TYPES: FieldTypes = {
  cat: 'category',
  grp: 'category',
  num: 'quantitative',
  when: 'temporal',
};

function candidate(id: (typeof CANDIDATE_IDS)[number]) {
  return CANDIDATES.find((entry) => entry.id === id)!;
}

describe('questionColumn — the schema column a question names', () => {
  it('matches a field token and prefers the best positive score', () => {
    expect(questionColumn(['cat', 'grp', 'other'], 'Show totals by grp')).toBe('grp');
  });

  it('matches a trailing-s stem and returns nothing when the score is below one', () => {
    expect(questionColumn(['orders_code'], 'the order count')).toBeUndefined();
    // A tie goes to the alphabetically first column: `cat` and `orders_code` both score one.
    expect(questionColumn(['orders_code', 'cat'], 'orders and cat')).toBe('cat');
  });

  it('breaks a tie alphabetically and ignores short tokens', () => {
    expect(questionColumn(['zz_grp', 'aa_grp'], 'by grp')).toBe('aa_grp');
    expect(questionColumn(['id'], 'id')).toBeUndefined();
  });

  it('returns nothing for no columns', () => {
    expect(questionColumn([], 'question')).toBeUndefined();
  });
});

describe('count-group-color — structural channel completion', () => {
  it('adds color from the question-named unused schema column', () => {
    const chart = { mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } };
    expect(candidate('count-group-color').rewrite(chart, 'count per grp', TYPES)).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } },
    });
  });

  it('fires on no other mark, encoding, count, or already-coloured chart', () => {
    const rewrite = candidate('count-group-color').rewrite;
    expect(rewrite({ mark: 'line', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }, 'grp', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar' }, 'grp', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { field: 'num' } } }, 'grp', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } } }, 'grp', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: { y: { aggregate: 'count' } } }, 'grp', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }, 'nothing here', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar', encoding: { x: { field: 'cat', aggregate: 'count' }, y: { aggregate: 'count' } } }, 'grp', TYPES))
      .toEqual({ mark: 'bar', encoding: { x: { field: 'cat', aggregate: 'count' }, y: { aggregate: 'count' }, color: { field: 'grp' } } });
  });

  it('skips already-used fields and ignores non-record encoding slots', () => {
    const rewrite = candidate('count-group-color').rewrite;
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, hint: 'x' },
    }, 'grp', TYPES)).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, hint: 'x', color: { field: 'grp' } },
    });
  });
});

describe('filter-literal-coercion — numeric strings compare as numbers', () => {
  it('parses array and scalar filter literals in one transform', () => {
    const rewritten = candidate('filter-literal-coercion').rewrite({
      mark: 'bar',
      encoding: { x: { field: 'cat' } },
      transform: [
        { filter: { field: 'num', oneOf: ['1', '2.5', 'x'] } },
        { filter: { field: 'num', gt: '0' } },
        { filter: { field: 'num', range: [1, 2] } },
        { filter: { field: 'num', equal: '3' } },
      ],
    }, 'q', TYPES);
    expect(rewritten).toEqual({
      mark: 'bar',
      encoding: { x: { field: 'cat' } },
      transform: [
        { filter: { field: 'num', oneOf: [1, 2.5, 'x'] } },
        { filter: { field: 'num', gt: 0 } },
        { filter: { field: 'num', range: [1, 2] } },
        { filter: { field: 'num', equal: 3 } },
      ],
    });
  });

  it('returns undefined without a transform, a filter, a literal, or a numeric change', () => {
    const rewrite = candidate('filter-literal-coercion').rewrite;
    expect(rewrite({ mark: 'bar' }, 'q', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar', transform: [null, { filter: null }, { filter: { field: 'num' } }] }, 'q', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'bar', transform: [{ filter: { field: 'cat', oneOf: ['a'] } }] }, 'q', TYPES)).toBeUndefined();
  });
});

describe('mark-from-encoding — the grammar fixes the mark', () => {
  const rewrite = candidate('mark-from-encoding').rewrite;
  it('maps theta to arc', () => {
    expect(rewrite({ mark: 'bar', encoding: { theta: { aggregate: 'count' } } }, 'q', TYPES))
      .toEqual({ mark: 'arc', encoding: { theta: { aggregate: 'count' } } });
  });
  it('maps a colour-count heatmap to rect', () => {
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'cat' }, y: { field: 'grp' }, color: { aggregate: 'count' } },
    }, 'q', TYPES)?.mark).toBe('rect');
  });
  it('maps a temporal x to line', () => {
    expect(rewrite({ mark: 'bar', encoding: { x: { field: 'when' }, y: { aggregate: 'count' } } }, 'q', TYPES)?.mark)
      .toBe('line');
    expect(rewrite({ mark: 'point', encoding: { x: { field: 'when' } } }, 'q', TYPES)).toBeUndefined();
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'when' }, y: { field: 'num' } },
    }, 'q', TYPES)?.mark).toBe('line');
    expect(rewrite({
      mark: 'point',
      encoding: { x: { field: 'when' }, y: { field: 'num' } },
    }, 'q', TYPES)).toBeUndefined();
  });
  it('maps two quantitative axes to point', () => {
    expect(rewrite({
      mark: 'bar',
      encoding: { x: { field: 'num' }, y: { field: 'num' } },
    }, 'q', TYPES)?.mark).toBe('point');
  });
  it('leaves an unchanged or encoding-less chart alone', () => {
    expect(rewrite({ mark: 'bar' }, 'q', TYPES)).toBeUndefined();
    expect(rewrite({ mark: 'rect', encoding: { x: { field: 'cat' }, y: { field: 'grp' }, color: { aggregate: 'count' } } }, 'q', TYPES))
      .toBeUndefined();
  });
});

describe('draftShapeOf — the shape and renderability bar', () => {
  it('counts malformed drafts and duplicate channel fields without touching valid ones', () => {
    const shape = draftShapeOf([
      [
        null,
        { mark: 3, encoding: {} },
        { mark: 'area', encoding: {} },
        { mark: 'bar', encoding: {} },
        { mark: 'bar', encoding: 'x' },
        { mark: 'bar', encoding: { x: { field: 'a' }, z: { field: 'b' } } },
        { mark: 'bar', encoding: { x: 'a' } },
        { mark: 'bar', encoding: { x: { field: 'a' }, y: { field: 'b' } } },
        { mark: 'bar', encoding: { x: { field: 'a' }, y: { field: 'A' }, color: { aggregate: 'count' } } },
      ],
      [],
    ]);
    expect(shape).toEqual({ charts: 9, malformed: 6, duplicateFields: 1 });
  });

  it('reports a per-candidate shape comparison that passes when nothing regressed', () => {
    const artifact = {
      samples: [{
        csv: 't.csv',
        question: 'count per grp',
        predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
        golds: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } } }],
      }],
    };
    const survey = surveyCandidate(candidate('count-group-color'), artifact, { 't.csv': TYPES });
    expect(survey.shape).toEqual({
      base: { charts: 1, malformed: 0, duplicateFields: 0 },
      arm: { charts: 1, malformed: 0, duplicateFields: 0 },
      noRegression: true,
    });
  });
});

describe('surveyCandidate on top of constraints a caller already ships', () => {
  // The constrained baseline a product arm already reads is `SHIPPED_CHART_CONSTRAINTS`; a new
  // candidate has to be priced against that baseline, not against the raw model reply, because a
  // question that needs both edits is miss for the base and hit for the arm only when the base is
  // applied first. The fixture below is such a question: a bar count over `cat` without colour and
  // a filter whose `oneOf` is written as numeric strings.
  const artifact = {
    split: 'dev',
    model: 'fixture',
    samples: [{
      csv: 't',
      question: 'count per grp',
      predictions: [{
        mark: 'bar',
        encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } },
        transform: [{ filter: { field: 'num', oneOf: ['1', '2'] } }],
      }],
      golds: [{
        mark: 'bar',
        encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } },
        transform: [{ filter: { field: 'num', oneOf: [1, 2] } }],
      }],
    }],
  };

  it('applies the base constraints to every prediction before surveying the candidate', () => {
    const plain = surveyCandidate(candidate('filter-literal-coercion'), artifact, { t: TYPES });
    expect(plain.baseConstraints).toEqual([]);
    expect(plain.base.f1[3]).toBe(0);
    expect(plain.arm.f1[3]).toBe(0);
    expect(plain.deltaPp).toBe(0);
    expect(plain.changed).toBe(1);

    const based = surveyCandidate(candidate('filter-literal-coercion'), artifact, { t: TYPES }, {
      baseConstraints: ['count-group-color'],
    });
    expect(based.baseConstraints).toEqual(['count-group-color']);
    expect(based.base.f1[3]).toBe(0);
    expect(based.arm.f1[3]).toBe(1);
    expect(based.deltaPp).toBe(100);
    expect(based.wins).toBe(1);
    expect(based.changed).toBe(1);
    expect(based.shape.noRegression).toBe(true);
  });

  it('forwards the base constraints through the artifact survey and the CLI flags', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvconstraints-base-'));
    const artifactPath = join(dir, 'arm.json');
    const metadataPath = join(dir, 'metadata.json');
    const out = join(dir, 'out.json');
    writeFileSync(artifactPath, JSON.stringify(artifact));
    writeFileSync(metadataPath, JSON.stringify({ types: { t: TYPES } }));
    const survey = surveyArtifact(artifactPath, JSON.parse(readFileSync(metadataPath, 'utf8')), 'filter-literal-coercion', {
      baseConstraints: ['count-group-color'],
    });
    expect(survey.candidates[0]!.baseConstraints).toEqual(['count-group-color']);
    expect(survey.candidates[0]!.deltaPp).toBeGreaterThan(0);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(main([
        '--artifact', artifactPath, '--metadata', metadataPath, '--out', out,
        '--candidate', 'filter-literal-coercion', '--base', 'shipped',
      ])).toBe(0);
      expect(main(['--artifact', artifactPath, '--metadata', metadataPath, '--base', 'none'])).toBe(0);
      expect(main([
        '--artifact', artifactPath, '--metadata', metadataPath, '--base', 'count-group-color, mark-from-encoding',
      ])).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const written = JSON.parse(readFileSync(out, 'utf8')) as { candidates: { baseConstraints: string[] }[] };
    expect(written.candidates[0]!.baseConstraints).toEqual(['count-group-color']);
    expect(() => main(['--artifact', artifactPath, '--metadata', metadataPath, '--base', 'nope']))
      .toThrow(/--base/);
    expect(() => main(['--artifact', artifactPath, '--metadata', metadataPath, '--base', '']))
      .toThrow(/--base/);
  });
});

describe('surveyCandidate / surveyArtifact / main', () => {
  const metadata = { types: { t: TYPES } };
  const artifact = {
    split: 'dev',
    model: 'fixture',
    samples: [
      {
        csv: 't',
        question: 'count per grp',
        predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
        golds: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' }, color: { field: 'grp' } } }],
      },
      {
        csv: 't',
        question: 'count per grp',
        predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
        golds: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
      },
    ],
  };

  it('scores both sides and counts wins and losses per question', () => {
    const result = surveyCandidate(candidate('count-group-color'), artifact, { t: TYPES });
    expect(result.questions).toBe(2);
    expect(result.changed).toBe(2);
    expect(result.wins).toBe(1);
    expect(result.losses).toBe(1);
    expect(result.clearsBar).toBe(false);
    expect(result.deltaPp).toBe(0);
  });

  it('refuses an artifact without samples', () => {
    expect(() => surveyCandidate(candidate('count-group-color'), {}, {})).toThrow(/samples/);
  });

  it('proposes the highest-clearing candidate and refuses an unknown one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvconstraints-'));
    const artifactPath = join(dir, 'arm.json');
    const metadataPath = join(dir, 'metadata.json');
    const winOnly = { ...artifact, samples: [artifact.samples[0]] };
    writeFileSync(artifactPath, JSON.stringify(winOnly));
    writeFileSync(metadataPath, JSON.stringify(metadata));
    const survey = surveyArtifact(artifactPath, metadata);
    expect(survey.candidates).toHaveLength(3);
    expect(survey.split).toBe('dev');
    expect(survey.model).toBe('fixture');
    expect(survey.proposed).toBe('count-group-color');
    const tied = join(dir, 'tied.json');
    writeFileSync(tied, JSON.stringify(artifact));
    expect(surveyArtifact(tied, metadata).proposed).toBeUndefined();
    // A sparse artifact: unknown table, missing question/golds/predictions, a non-record prediction,
    // and no split or model name all take the defaults rather than crashing the survey.
    const sparse = {
      samples: [
        { csv: 'unknown', predictions: ['not-a-chart', 7] },
        { csv: 't', question: 'grp', predictions: null, golds: null },
        {
          csv: 't',
          predictions: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
          golds: [{ mark: 'bar', encoding: { x: { field: 'cat' }, y: { aggregate: 'count' } } }],
        },
      ],
    };
    writeFileSync(tied, JSON.stringify(sparse));
    const sparseSurvey = surveyArtifact(tied, metadata);
    expect(sparseSurvey.split).toBe('');
    expect(sparseSurvey.model).toBe('');
    expect(sparseSurvey.candidates[0]!.questions).toBe(3);
    expect(() => surveyArtifact(artifactPath, metadata, 'nope' as never)).toThrow(/unknown candidate/);
    const only = surveyArtifact(artifactPath, metadata, 'filter-literal-coercion');
    expect(only.candidates).toHaveLength(1);
  });

  it('runs the CLI, writes the survey and prints one line per candidate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nvconstraints-cli-'));
    const artifactPath = join(dir, 'arm.json');
    const metadataPath = join(dir, 'metadata.json');
    const out = join(dir, 'out.json');
    writeFileSync(artifactPath, JSON.stringify(artifact));
    writeFileSync(metadataPath, JSON.stringify(metadata));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(main(['--artifact', artifactPath, '--metadata', metadataPath, '--out', out])).toBe(0);
      expect(spy).toHaveBeenCalled();
      expect(main(['--artifact', artifactPath, '--metadata', metadataPath])).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(() => main(['--metadata', metadataPath])).toThrow(/--artifact and --metadata/);
    expect(() => main(['--artifact', artifactPath, '--metadata', metadataPath, '--candidate', 'nope']))
      .toThrow(/--candidate/);
  });
});
