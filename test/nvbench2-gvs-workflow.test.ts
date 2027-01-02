/**
 * The GVS fitting workflow is read here rather than run: its two failures are silent ones.
 *
 * A wrong artifact digest refuses every dispatch before any spend, and a key interpolated into a
 * shell line or an `echo` prints the Org secret into a public log. Both are properties of the file
 * that no runner result can show — a green run tells a reader neither that the frozen bytes were the
 * pinned ones (if the check were missing) nor that the key stayed out of the transcript.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(resolve(process.cwd(), '.github/workflows/nvbench2-gvs.yml'), 'utf8');
const lines = workflow.split('\n');

describe('nvbench2-gvs.yml pins the frozen arms and keeps the key in the environment', () => {
  it('is dispatch-only, so a push never spends embedding tokens on an unchanged reading', () => {
    const trigger = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'));
    expect(trigger).toContain('\n  workflow_dispatch:');
    expect(trigger).not.toContain('\n  push:');
    expect(trigger).not.toContain('\n  pull_request:');
    expect(trigger).not.toContain('\n  schedule:');
  });

  it('offers a quoted choice of embedding tiers and defaults to the hosted semantic tier', () => {
    const input = workflow.slice(workflow.indexOf('      embedding:'), workflow.indexOf('      artifacts_ref:'));
    expect(input).toContain("default: 'zhipu'");
    expect(input).toContain('type: choice');
    expect(input).toContain("          - 'zhipu'");
    expect(input).toContain("          - 'hash'");
  });

  it('offers the base and channel selectors and defaults to the round-505 base selector', () => {
    const input = workflow.slice(workflow.indexOf('      selector:'), workflow.indexOf('      artifacts_ref:'));
    expect(input).toContain("default: 'base'");
    expect(input).toContain('type: choice');
    expect(input).toContain("          - 'base'");
    expect(input).toContain("          - 'channel'");
    expect(workflow).toContain('SELECTOR: ${{ inputs.selector }}');
    expect(workflow).toContain('--selector "$SELECTOR"');
  });

  it('offers the legacy, wide and composed candidate pools and defaults to the round-512 legacy pool', () => {
    const input = workflow.slice(workflow.indexOf('      pool:'), workflow.indexOf('      artifacts_ref:'));
    expect(input).toContain("default: 'legacy'");
    expect(input).toContain('type: choice');
    expect(input).toContain("          - 'legacy'");
    expect(input).toContain("          - 'wide'");
    expect(input).toContain("          - 'composed'");
    expect(input).toContain("          - 'complete'");
    expect(input).toContain("          - 'complete-filter'");
  });

  it('offers the three round-526 arms with per-arm backoff and pacing env', () => {
    const input = workflow.slice(workflow.indexOf('      arm:'), workflow.indexOf('      artifacts_ref:'));
    expect(input).toContain("default: 'control'");
    expect(input).toContain("          - 'control'");
    expect(input).toContain("          - 'template-calibration'");
    expect(input).toContain("          - 'overlap-exponent'");
    expect(input).toContain("          - 'origin-rank'");
    expect(input).toContain("          - 'template-calibration-zero'");
    expect(input).toContain("          - 'source-calibration-zero'");
    expect(input).toContain("          - 'warn-features-zero'");
    expect(input).toContain("          - 'source-template-calibration-zero'");
    expect(input).toContain("          - 'source-best-calibration-zero'");
    expect(input).toContain("          - 'warn-interaction-zero'");
    expect(input).toContain("          - 'source-beta-calibration-zero'");
    expect(input).toContain("          - 'source-shrink-calibration-zero'");
    expect(input).toContain("          - 'rank-band-calibration-zero'");
    expect(input).toContain("          - 'expected-f1-cutoff-zero'");
    expect(input).toContain("          - 'source-ensemble-calibration-zero'");
    expect(input).toContain("          - 'veto-agg-ungrounded-zero'");
    expect(input).toContain("          - 'veto-all-ungrounded-zero'");
    expect(input).toContain("          - 'veto-ensemble-zero'");
    expect(input).toContain("          - 'veto-aware-calibration-zero'");
    expect(input).toContain("          - 'veto-ensemble-aware-zero'");
    expect(input).toContain("          - 'veto-graded-zero'");
    expect(input).toContain("          - 'veto-ensemble-margin-zero'");
    expect(input).toContain("          - 'support-basis-zero'");
    expect(input).toContain("          - 'query-basis-zero'");
    expect(input).toContain("          - 'query-basis-dedup'");
    expect(input).toContain("          - 'query-basis-rescue'");
    expect(input).toContain("          - 'query-basis-pairwise'");
    expect(input).toContain("          - 'query-basis-hybrid'");
    expect(workflow).toContain('ARM: ${{ inputs.arm }}');
    expect(workflow).toContain('--arm "$ARM"');
    expect(workflow).toContain("NVBENCH2_EMBEDDING_RETRIES: '10'");
    expect(workflow).toContain("NVBENCH2_EMBEDDING_RETRY_DELAY_MS: '2000'");
    expect(workflow).toContain("NVBENCH2_EMBEDDING_MAX_RETRY_DELAY_MS: '60000'");
    expect(workflow).toContain('NVBENCH2_EMBEDDING_MIN_INTERVAL_MS: ${{ inputs.embedding_interval_ms }}');
    expect(workflow).toContain('-${{ inputs.arm }}');
  });

  it('pins the three frozen artifact digests and verifies them before the fit', () => {
    for (const digest of [
      '1735f6ab6200583536495fb8b2cc844475a5f1718d1cc0dffe437ccb324505c5',
      'e9820c384d205e8270330ab9b6e6bf9ea28894f593031d0f2d7078aa3755ea5d',
      '3af7095a334d91d36c2197145acbccaa6eeb4538b033338e46bf701c33fcc5c7',
    ]) {
      expect(workflow).toContain(digest);
    }
    expect(workflow).toContain('readings/506-nvbench/artifacts');
    expect(workflow).toContain('sha256sum -c -');
    const download = workflow.slice(workflow.indexOf('Download the frozen arms'));
    const fit = workflow.slice(workflow.indexOf('Fit and price the policy'));
    expect(download.indexOf('sha256sum -c -')).toBeGreaterThan(0);
    expect(workflow.indexOf('sha256sum -c -')).toBeLessThan(workflow.indexOf('bench:nvbench2:fit-gvs'));
    expect(fit).toContain('--artifact eval/out/artifacts/chat-dev.json');
    expect(fit).toContain('--confirm eval/out/artifacts/reasoner-dev.json');
    expect(fit).toContain('--test eval/out/artifacts/chat-test.json');
  });

  it('interpolates the secret only into an env mapping, never into a shell line', () => {
    const keyLines = lines.filter((line) => line.includes('ZHIPU_API_KEY'));
    expect(keyLines).toEqual(['          ZHIPU_API_KEY: ${{ secrets.ZHIPU_API_KEY }}']);
    expect(workflow).not.toContain('secrets.ZHIPU_API_KEY }}$');
    expect(workflow).not.toMatch(/echo.*secrets\./);
  });

  it('runs the fit with the requested tier, uploads on both outcomes and waits for its slot', () => {
    expect(workflow).toContain('pnpm bench:nvbench2:fit-gvs');
    expect(workflow).toContain('--embedding "$EMBEDDING_MODE"');
    expect(workflow).toContain('--pool "$POOL"');
    expect(workflow).toContain('EMBEDDING_MODE: ${{ inputs.embedding }}');
    expect(workflow).toContain('POOL: ${{ inputs.pool }}');
    const upload = workflow.slice(workflow.indexOf('Upload the policy and report'));
    expect(upload.slice(0, 120)).toContain('if: always()');
    expect(upload).toContain('name: nvbench2-gvs-${{ inputs.embedding }}-${{ inputs.pool }}-${{ inputs.selector }}');
    expect(upload).toContain('if-no-files-found: error');
    expect(upload).toContain('eval/out/nvbench2-fitted-policy.json');
    expect(upload).toContain('eval/out/nvbench2-fit-report.json');
    expect(workflow).toContain('group: nvbench2-gvs-${{ github.ref }}-${{ inputs.embedding }}-${{ inputs.pool }}-${{ inputs.selector }}');
    expect(workflow).toMatch(/^\s*cancel-in-progress:\s*false\s*$/mu);
  });

  it('summarises the report the fit writes, so a dispatch leaves a reading on the run page', () => {
    const summary = workflow.slice(workflow.indexOf('Publish the summary'));
    expect(summary).toContain('eval/out/nvbench2-fit-report.json');
    expect(summary).toContain('GITHUB_STEP_SUMMARY');
    expect(summary).toContain('payload.prices.map');
    expect(summary).toContain('payload.test');
    expect(summary).toContain('payload.pool');
    expect(summary).toContain('payload.selector');
    expect(summary).toContain("payload.selector === 'channel'");
  });
});
