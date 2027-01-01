/**
 * The selector workflow is read here rather than run: its failures are the silent ones.
 *
 * A wrong digest refuses every dispatch before any spend, a key interpolated into a shell line
 * would print the Org secret into a public log, and a cache key naming a workflow input is a key
 * GitHub refuses. All three are properties of the file that no runner result can show.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(resolve(process.cwd(), '.github/workflows/nvbench2-llm-select.yml'), 'utf8');
const lines = workflow.split('\n');

describe('nvbench2-llm-select.yml pins the frozen arm and keeps the key in the environment', () => {
  it('is dispatch-only and queues one instrument at a time', () => {
    const trigger = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'));
    expect(trigger).toContain('\n  workflow_dispatch:');
    expect(trigger).not.toContain('\n  push:');
    expect(trigger).not.toContain('\n  pull_request:');
    expect(trigger).not.toContain('\n  schedule:');
    expect(workflow).toContain('group: nvbench2-llm-select-${{ github.ref }}-${{ inputs.arm }}-${{ inputs.model }}-k${{ inputs.k }}');
    expect(workflow).toMatch(/^\s*cancel-in-progress:\s*false\s*$/mu);
    // The reasoning tier is serial and slow: a 90-minute ceiling cancelled the 665-question
    // confirmation at question ~450, and the saved answer store is what lets the re-dispatch resume.
    expect(workflow).toContain('timeout-minutes: 240');
  });

  it('lets a dispatch name the frozen arm but not the bytes it trusts', () => {
    const arm = workflow.slice(workflow.indexOf('      arm:'), workflow.indexOf('      model:'));
    expect(arm).toContain("default: 'chat-dev'");
    expect(arm).toContain('type: choice');
    expect(arm).toContain("          - 'chat-dev'");
    expect(arm).toContain("          - 'reasoner-dev'");
    // The digests are constants of the file: a digest input would let a dispatch choose its own bytes.
    expect(workflow).not.toContain('sha256:');
    expect(lines.filter((line) => line.includes('SHA256: ')).length).toBe(2);
  });

  it('defaults to the chat-first ceiling the candidate was priced at', () => {
    const input = workflow.slice(workflow.indexOf('      budget:'), workflow.indexOf('      resamples:'));
    expect(input).toContain("default: '4.24'");
    const model = workflow.slice(workflow.indexOf('      model:'), workflow.indexOf('      provider:'));
    expect(model).toContain("default: 'deepseek-chat'");
  });

  it('pins both frozen arms by digest and verifies the requested one before the selector runs', () => {
    expect(workflow).toContain('1735f6ab6200583536495fb8b2cc844475a5f1718d1cc0dffe437ccb324505c5');
    expect(workflow).toContain('e9820c384d205e8270330ab9b6e6bf9ea28894f593031d0f2d7078aa3755ea5d');
    expect(workflow).toContain('readings/506-nvbench/artifacts');
    expect(workflow).toContain('sha256sum -c -');
    const download = workflow.slice(workflow.indexOf('Download the frozen arm'), workflow.indexOf('Name the instrument'));
    expect(download).toContain('case "$ARM" in');
    expect(download).toContain('chat-dev) sha="$CHAT_DEV_SHA256" ;;');
    expect(download).toContain('reasoner-dev) sha="$REASONER_DEV_SHA256" ;;');
    expect(download).toContain('unknown frozen arm');
    expect(download).toContain('"$base/$ARM.json.gz" | gunzip > "eval/out/artifacts/$ARM.json"');
    expect(download).toContain('echo "$sha  eval/out/artifacts/$ARM.json" | sha256sum -c -');
    const verify = workflow.indexOf('sha256sum -c -');
    const run = workflow.indexOf('bench:nvbench2:llm-select');
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(run);
  });

  it('interpolates the secrets only into env mappings, never into a shell line', () => {
    const keyLines = lines.filter((line) => line.includes('DEEPSEEK_API_KEY'));
    expect(keyLines).toEqual([
      "      LLM_API_KEY: ${{ inputs.provider == 'deepseek' && secrets.DEEPSEEK_API_KEY || secrets.ZHIPU_API_KEY }}",
    ]);
    expect(workflow).not.toMatch(/echo.*secrets\./);
  });

  it('keys the answer cache on the request without interpolating an input into a key', () => {
    const restore = workflow.slice(workflow.indexOf('Keep the answers already paid for'), workflow.indexOf('Run the selector arm'));
    expect(restore).toContain('actions/cache/restore@v4');
    expect(restore).toContain('nvbench2-llm-select-answers-${{ steps.instrument.outputs.slug }}-mt${{ steps.instrument.outputs.mt }}');
    expect(restore).toContain("hashFiles('eval/nvbench2/llm-select.ts'");
    expect(restore).not.toContain('inputs.');
    const keyLine = lines.find((line) => line.includes('nvbench2-llm-select-answers-'));
    expect(keyLine).not.toContain('${{ inputs.');
    const save = workflow.slice(workflow.indexOf('Keep what this run paid for'));
    expect(save.slice(0, 140)).toContain('if: always()');
    expect(save).toContain('actions/cache/save@v4');
    // A run's own key carries its run id, so a save can neither collide with an existing key nor
    // shadow the answers a later run adds; old answers come back through the restore prefix.
    expect(restore).toContain("-r${{ github.run_id }}");
    expect(restore.slice(restore.indexOf('restore-keys'))).not.toContain('run_id');
  });

  it('runs the selector under the requested ceiling and leaves a reading on the run page', () => {
    expect(workflow).toContain('pnpm bench:nvbench2:llm-select');
    expect(workflow).toContain('--artifact "eval/out/artifacts/$ARM.json"');
    expect(workflow).toContain('--arm "$ARM"');
    expect(workflow).toContain('--budget "${{ inputs.budget }}"');
    expect(workflow).toContain('--out eval/out/nvbench2-llm-select.json');
    const upload = workflow.slice(workflow.indexOf('Upload the select report'));
    expect(upload.slice(0, 120)).toContain('if: always()');
    expect(upload).toContain('eval/out/nvbench2-llm-select.json');
    // A missing report is a failed measurement: an upload configured to warn would turn a refusal
    // into a green job with no artifact.
    expect(upload).toContain('if-no-files-found: error');
    const summary = workflow.slice(workflow.indexOf('Publish the summary'));
    expect(summary).toContain('GITHUB_STEP_SUMMARY');
    expect(summary).toContain('payload.gate.passed');
    expect(summary).toContain('delta.mcnemarP');
  });
});
