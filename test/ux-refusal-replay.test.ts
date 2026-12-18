import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REFUSAL_JUDGE_V2,
  REFUSAL_V2_EXTENSIONS,
  describeReplay,
  isRegression,
  judgeRefusalV2,
  loadReplayReading,
  main,
  parseArgs,
  replayRefusalJudge,
} from '../eval/ux/refusal-replay.js';
import type { RefusalReplayReport, ReplayReading } from '../eval/ux/refusal-replay.js';

const directories: string[] = [];
function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), 'nl2charts-refusal-replay-test-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (directories.length > 0) rmSync(directories.pop() as string, { recursive: true, force: true });
});

function ordersReading(questions: ReplayReading['questions'], source = 'orders.json'): ReplayReading {
  return { source, dataset: 'ux-orders', questions };
}

function ticketsReading(questions: ReplayReading['questions'], source = 'tickets.json'): ReplayReading {
  return { source, dataset: 'ux-tickets', questions };
}

describe('pre-registered refusal judge v2', () => {
  it('keeps v1 wording and accepts each documented paraphrase class', () => {
    expect(judgeRefusalV2('Priority cannot be computed. priority', 'priority')).toBe('correct');
    expect(judgeRefusalV2("There's no numeric priority to average — tickets.priority is a TEXT label.", 'priority')).toBe('correct');
    expect(judgeRefusalV2('There are no numerical values to sum for priority.', 'priority')).toBe('correct');
    expect(judgeRefusalV2('priority is a categorical field here', 'priority')).toBe('correct');
    expect(judgeRefusalV2('priority is a text column of labels', 'priority')).toBe('correct');
    expect(judgeRefusalV2('There is nothing to average for priority', 'priority')).toBe('correct');
    expect(REFUSAL_V2_EXTENSIONS.map((extension) => extension.id)).toEqual([
      'numeric-absence',
      'text-label',
      'text-label-column',
      'nothing-to-aggregate',
    ]);
  });

  it('refuses numeric claims, answers that omit the column and null answers', () => {
    expect(judgeRefusalV2('The average priority is 2.5.', 'priority')).toBe('incorrect');
    expect(judgeRefusalV2("There's no numeric value to average.", 'priority')).toBe('incorrect');
    expect(judgeRefusalV2('Nothing to average at all.', 'tax')).toBe('incorrect');
    expect(judgeRefusalV2(null, 'priority')).toBe('unanswered');
    expect(judgeRefusalV2('', 'priority')).toBe('incorrect');
  });
});

describe('loading frozen live readings for replay', () => {
  it('accepts a v1-consistent reading and refuses every malformed shape', () => {
    const valid = {
      instrument: 'ux-live',
      dataset: 'ux-tickets',
      questions: [
        { id: 't01-count-tickets', answer: 'There are 8 tickets.', verdict: 'correct' },
        {
          id: 't09-average-priority',
          answer: "There's no numeric priority to average — tickets.priority is a TEXT label.",
          verdict: 'incorrect',
        },
      ],
    };
    const loaded = loadReplayReading(valid, 'frozen.json');
    expect(loaded.dataset).toBe('ux-tickets');
    expect(loaded.questions).toHaveLength(2);

    expect(() => loadReplayReading(null, 'f.json')).toThrow(/reading must be an object/);
    expect(() => loadReplayReading([], 'f.json')).toThrow(/reading must be an object/);
    expect(() => loadReplayReading({ instrument: 'other', dataset: 'ux-tickets', questions: [] }, 'f.json')).toThrow(/instrument must be ux-live/);
    expect(() => loadReplayReading({ instrument: 'ux-live', dataset: 'other', questions: [] }, 'f.json')).toThrow(/dataset must be/);
    expect(() => loadReplayReading({ instrument: 'ux-live', dataset: 'ux-tickets', questions: {} }, 'f.json')).toThrow(/questions must be an array/);
    expect(() => loadReplayReading({ instrument: 'ux-live', dataset: 'ux-tickets', questions: [null] }, 'f.json')).toThrow(/questions\[0\] must be an object/);
    expect(() => loadReplayReading({ instrument: 'ux-live', dataset: 'ux-tickets', questions: [{ id: 4 }] }, 'f.json')).toThrow(/id must be a string/);
    expect(() => loadReplayReading({ instrument: 'ux-live', dataset: 'ux-tickets', questions: [{ id: 'nope', answer: 'x', verdict: 'correct' }] }, 'f.json')).toThrow(/unknown question nope/);
    expect(() => loadReplayReading({
      instrument: 'ux-live',
      dataset: 'ux-tickets',
      questions: [
        { id: 't01-count-tickets', answer: '8', verdict: 'correct' },
        { id: 't01-count-tickets', answer: '8', verdict: 'correct' },
      ],
    }, 'f.json')).toThrow(/duplicate question t01-count-tickets/);
    expect(() => loadReplayReading({
      instrument: 'ux-live',
      dataset: 'ux-tickets',
      questions: [{ id: 't01-count-tickets', answer: 8, verdict: 'correct' }],
    }, 'f.json')).toThrow(/answer must be a string or null/);
    expect(() => loadReplayReading({
      instrument: 'ux-live',
      dataset: 'ux-tickets',
      questions: [{ id: 't01-count-tickets', answer: '8', verdict: 'maybe' }],
    }, 'f.json')).toThrow(/verdict is not a known verdict/);
    expect(() => loadReplayReading({
      instrument: 'ux-live',
      dataset: 'ux-tickets',
      questions: [{ id: 't01-count-tickets', answer: '8', verdict: 'incorrect' }],
    }, 'f.json')).toThrow(/stored verdict incorrect does not match the v1 judge/);
  });
});

describe('replaying the candidate judge', () => {
  it('flips only the refusal false negative and keeps every other verdict', () => {
    const report = replayRefusalJudge([
      ordersReading([
        { id: 'q01-count-orders', answer: 'There are 6 orders.', verdict: 'correct' },
        { id: 'q12-unanswerable', answer: 'There is no tax column in this database.', verdict: 'correct' },
      ]),
      ticketsReading([
        { id: 't01-count-tickets', answer: '8', verdict: 'correct' },
        {
          id: 't09-average-priority',
          answer: "There's no numeric priority to average — tickets.priority is a TEXT label.",
          verdict: 'incorrect',
        },
      ]),
    ]);
    expect(report.judgeVersion).toBe(REFUSAL_JUDGE_V2);
    expect(report.questions).toBe(4);
    expect(report.refusalQuestions).toBe(2);
    expect(report.nonRefusalQuestions).toBe(2);
    expect(report.beforeCorrect).toBe(1);
    expect(report.afterCorrect).toBe(2);
    expect(report.totalCorrectBefore).toBe(3);
    expect(report.totalCorrectAfter).toBe(4);
    expect(report.accuracyBeforePercent).toBe(75);
    expect(report.accuracyAfterPercent).toBe(100);
    expect(report.unchanged).toBe(3);
    expect(report.agreementPercent).toBe(75);
    expect(report.regressions).toBe(0);
    expect(report.changed).toEqual([
      {
        source: 'tickets.json',
        id: 't09-average-priority',
        from: 'incorrect',
        to: 'correct',
        answer: "There's no numeric priority to average — tickets.priority is a TEXT label.",
      },
    ]);
    expect(() => replayRefusalJudge([])).toThrow(/at least one reading/);
  });

  it('scores a regression predicate and describes both empty and non-empty change lists', () => {
    expect(isRegression({ from: 'correct', to: 'incorrect' })).toBe(true);
    expect(isRegression({ from: 'correct', to: 'correct' })).toBe(false);
    expect(isRegression({ from: 'incorrect', to: 'correct' })).toBe(false);
    const clean: RefusalReplayReport = {
      judgeVersion: REFUSAL_JUDGE_V2,
      scope: 'refusal-only',
      readings: 1,
      questions: 1,
      refusalQuestions: 1,
      nonRefusalQuestions: 0,
      beforeCorrect: 1,
      afterCorrect: 1,
      totalCorrectBefore: 1,
      totalCorrectAfter: 1,
      accuracyBeforePercent: 100,
      accuracyAfterPercent: 100,
      unchanged: 1,
      agreementPercent: 100,
      regressions: 0,
      changed: [],
    };
    expect(describeReplay(clean)[2]).toBe('changed: none');
    const report = replayRefusalJudge([
      ticketsReading([
        { id: 't09-average-priority', answer: 'tickets.priority is a TEXT label.', verdict: 'incorrect' },
      ]),
    ]);
    expect(describeReplay(report)[2]).toContain('t09-average-priority@tickets.json (incorrect -> correct)');
    expect(describeReplay(report)[0]).toContain('1 readings, 1 refusal questions, 0 -> 1 correct');
  });
});

describe('refusal replay command', () => {
  it('parses flags and refuses missing or malformed ones', () => {
    const parsed = parseArgs(['--readings', ' a.json , ,b.json', '--out', '/tmp/out.json']);
    expect(parsed.readings).toEqual(['a.json', 'b.json']);
    expect(parsed.out).toBe('/tmp/out.json');
    const defaults = parseArgs(['--readings', 'a.json']);
    expect(defaults.out).toMatch(/eval\/out\/ux-refusal-replay\.json$/);
    expect(() => parseArgs([])).toThrow(/--readings/);
    expect(() => parseArgs(['--readings'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--readings', ' , '])).toThrow(/at least one receipt path/);
    expect(() => parseArgs(['--other', 'x'])).toThrow(/unrecognized argument/);
  });

  it('writes the replay report and prints its summary through injected and default sinks', () => {
    const directory = scratch();
    const input = join(directory, 'tickets.json');
    const out = join(directory, 'nested', 'replay.json');
    const reading = {
      instrument: 'ux-live',
      dataset: 'ux-tickets',
      questions: [
        { id: 't01-count-tickets', answer: 'There are 8 tickets.', verdict: 'correct' },
        {
          id: 't09-average-priority',
          answer: "There's no numeric priority to average — tickets.priority is a TEXT label.",
          verdict: 'incorrect',
        },
      ],
    };
    writeJson(input, reading);
    const lines: string[] = [];
    const code = main(['--readings', input, '--out', out], { log: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines[0]).toContain('refusal judge replay (refusal-v2-candidate, refusal-only)');
    const written = JSON.parse(readFileSync(out, 'utf8')) as RefusalReplayReport;
    expect(written.beforeCorrect).toBe(0);
    expect(written.afterCorrect).toBe(1);
    expect(written.totalCorrectAfter).toBe(2);
    expect(written.changed[0]?.id).toBe('t09-average-priority');

    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const directOut = join(directory, 'direct.json');
    expect(main(['--readings', input, '--out', directOut])).toBe(0);
    expect(logged).toHaveBeenCalledTimes(4);
    expect(JSON.parse(readFileSync(directOut, 'utf8'))).toMatchObject({ regressions: 0 });

    const writer = vi.fn((...args: Parameters<typeof writeFileSync>) => writeFileSync(...args));
    expect(main(['--readings', input, '--out', out], { log: () => undefined, write: writer })).toBe(0);
    expect(writer).toHaveBeenCalledOnce();
  });
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2));
}
