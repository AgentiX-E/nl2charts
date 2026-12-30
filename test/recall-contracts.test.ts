import { describe, expect, it } from 'vitest';
import { RECALL_HEADING, readRecall, renderRecallText } from '@agentix-e/nl2charts-spec';
import type { RecallRequest, RecallSource } from '@agentix-e/nl2charts-spec';

const request: RecallRequest = {
  seam: 'semantic-authoring',
  question: 'revenue by region',
  schemaDigest: 'sha256-schema',
  modelDigest: 'sha256-model',
  failureClass: 'predicate',
  code: 'NL2C_E_EMPTY_RESULT',
  context: 'previous attempt selected the wrong column',
};

describe('renderRecallText', () => {
  it('renders nothing for an absent or blank answer', () => {
    expect(renderRecallText(undefined)).toBe('');
    expect(renderRecallText(null)).toBe('');
    expect(renderRecallText('')).toBe('');
    expect(renderRecallText('   \n\t ')).toBe('');
  });

  it('renders one heading and a quoted block, trimming outer whitespace', () => {
    expect(renderRecallText('  revenue excludes refunds \n')).toBe(`## ${RECALL_HEADING}\n\n> revenue excludes refunds`);
    expect(RECALL_HEADING).toBe('Recalled knowledge');
  });

  it('quotes every line, including empty ones, and normalises CRLF', () => {
    expect(renderRecallText('first\r\n\r\nsecond')).toBe(`## ${RECALL_HEADING}\n\n> first\n> \n> second`);
  });

  it('is byte-stable for equal input', () => {
    const text = 'rule one\nrule two';
    expect(renderRecallText(text)).toBe(renderRecallText(text));
  });
});

describe('readRecall', () => {
  it('passes the request through and renders a synchronous answer', async () => {
    const seen: RecallRequest[] = [];
    const source: RecallSource = {
      recall(input) {
        seen.push(input);
        return 'use the paid_rate metric for conversion questions';
      },
    };
    await expect(readRecall(source, request)).resolves.toBe(
      `## ${RECALL_HEADING}\n\n> use the paid_rate metric for conversion questions`,
    );
    expect(seen).toEqual([request]);
  });

  it('renders an asynchronous answer and an empty answer as the empty string', async () => {
    const asyncSource: RecallSource = { recall: () => Promise.resolve('async rule') };
    await expect(readRecall(asyncSource, request)).resolves.toContain('> async rule');
    const silent: RecallSource = { recall: () => Promise.resolve(undefined) };
    await expect(readRecall(silent, request)).resolves.toBe('');
    const blank: RecallSource = { recall: () => '  ' };
    await expect(readRecall(blank, request)).resolves.toBe('');
  });

  it('swallows a throwing source, synchronously or asynchronously', async () => {
    const syncThrow: RecallSource = {
      recall() {
        throw new Error('sync outage');
      },
    };
    await expect(readRecall(syncThrow, request)).resolves.toBe('');
    const asyncThrow: RecallSource = { recall: () => Promise.reject(new Error('async outage')) };
    await expect(readRecall(asyncThrow, request)).resolves.toBe('');
  });

  it('treats a non-string answer as empty', async () => {
    const wrong: RecallSource = { recall: () => 42 as unknown as string };
    await expect(readRecall(wrong, request)).resolves.toBe('');
  });
});
