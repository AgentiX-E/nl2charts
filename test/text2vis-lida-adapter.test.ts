/**
 * LIDA is the strongest training-free Text2Viz peer and, until this round, the one this repository
 * had only read at the source. A like-for-like reading needs LIDA to answer the same Text2Vis
 * questions with the same model and be graded by the same judge as our own arm. These tests pin
 * that contract before a dispatch spends a vision-judge call.
 *
 * LIDA is a chart system, not a Text2SQL pipeline, so it does not belong in the BIRD pins: adding
 * it there would make the SQL scorer read a chart as a statement. It gets its own config, runner
 * and dispatch, and these tests assert the two stay separate.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const PIN = join(ROOT, 'eval/text2vis/competitors/lida.json');
const RUNNER = join(ROOT, '.github/competitors/lida.sh');
const GENERATOR = join(ROOT, '.github/competitors/lida-generate.py');
const WORKFLOW = join(ROOT, '.github/workflows/text2vis-competitor.yml');
const SQL_PINS = join(ROOT, 'eval/competitors/pins.json');
const PIN_COMMIT = 'd892e20be0cf8263644f2575f097ccecebebf812';

describe('LIDA has a pinned, model-agnostic configuration before it can be dispatched', () => {
  const pinText = (): string => readFileSync(PIN, 'utf8');

  it('pins microsoft/lida at the audited commit under MIT', () => {
    expect(existsSync(PIN), PIN).toBe(true);
    const pin = JSON.parse(pinText());
    expect(pin.repo).toBe('microsoft/lida');
    expect(pin.commit).toBe(PIN_COMMIT);
    expect(pin.license).toBe('MIT');
  });

  it('does not contaminate the Text2SQL pins with a chart system', () => {
    const sql = JSON.parse(readFileSync(SQL_PINS, 'utf8'));
    expect(sql['lida']).toBeUndefined();
    // A Text2SQL pin carries a scorer contract (numbering, predictions, entrypoint). A chart
    // system has none of those; its config must not impersonate one even in its fields.
    const pin = JSON.parse(pinText());
    expect(pin.numbering).toBeUndefined();
    expect(pin.predictions).toBeUndefined();
    expect(pin.entrypoint).not.toMatch(/run\.py/);
  });
});

describe('the LIDA runner holds the model fixed and feeds it Text2Vis', () => {
  // The runner is a pair: the shell orchestrates, the Python generator drives LIDA. Both are
  // read so a contract can live in whichever file actually owns it.
  const body = (): string => `${readFileSync(RUNNER, 'utf8')}\n${readFileSync(GENERATOR, 'utf8')}`;

  it('exists and refuses to write a partial figure set', () => {
    expect(existsSync(RUNNER), RUNNER).toBe(true);
    expect(existsSync(GENERATOR), GENERATOR).toBe(true);
    expect(readFileSync(RUNNER, 'utf8')).toContain('set -euo pipefail');
  });

  it('points llmx at our DeepSeek endpoint and names the model from the environment', () => {
    expect(body()).toContain('OPENAI_API_KEY');
    expect(body()).toContain('OPENAI_BASE_URL');
    expect(body()).toContain('LLM_MODEL');
    // The model name goes through llmx config, not a hardcoded gpt string.
    expect(body()).toMatch(/TextGenerationConfig/);
  });

  it('reads Table Data and Question from the same Text2Vis corpus our arm answers', () => {
    expect(body()).toMatch(/Table Data/);
    expect(body()).toMatch(/Question/);
    expect(body()).toMatch(/Text2Vis\.csv/);
  });

  it('produces figures in the layout our judge grades, not its own report format', () => {
    expect(body()).toMatch(/\.png/);
    expect(body()).toMatch(/render/);
  });
});

describe('the generator calls LIDA real API, not an imagined one', () => {
  // A source-level check against the pinned manager.py method set. The first generator draft used
  // `generate_goals`, which does not exist (the method is `goals`), and re-executed chart code
  // that `visualize` had already executed — a bug that only a real run or this check catches.
  const generator = (): string => readFileSync(GENERATOR, 'utf8');

  it('uses goals(), the method the pinned manager actually defines', () => {
    expect(generator()).toMatch(/manager\.goals\(/);
    expect(generator()).not.toMatch(/manager\.generate_goals\(/);
  });

  it('grades the chart the executor produced, not a second execution of its code', () => {
    // visualize() returns executed Chart objects with a raster; savefig writes that PNG. Re-exec
    // would run the program twice and no longer be LIDA's figure.
    expect(generator()).toMatch(/\.savefig\(/);
    expect(generator()).not.toMatch(/matplotlib\.use\('Agg'\)/);
    expect(generator()).not.toMatch(/exec\(compile\(/);
  });

  it('refuses a chart whose execution reported failure', () => {
    // The status is read defensively (getattr) because a ChartExecutorResponse may not be a dict.
    expect(generator()).toMatch(/getattr\(chart,\s*["']status["']/);
  });

  it('creates the artifact parent directory before writing, so the scorer input can land', () => {
    // Run 46272716486 generated all 100 figures and then died on FileNotFoundError: eval/out/ did
    // not exist on a fresh runner, so the artifact the judge reads was never written. The PNG dir
    // is created separately; the render artifact's own parent must be too. Source-level check
    // because the generator needs LIDA installed to execute.
    const src = generator();
    expect(src).toMatch(/Path\(args\.artifact\)\.parent\.mkdir\(parents=True, exist_ok=True\)/);
    const writeAt = src.indexOf('Path(args.artifact).write_text');
    const mkdirAt = src.indexOf('Path(args.artifact).parent.mkdir');
    expect(mkdirAt).toBeGreaterThan(-1);
    expect(mkdirAt).toBeLessThan(writeAt);
  });
});

describe('the Text2Viz competitor dispatch grades LIDA with our instruments', () => {
  const body = (): string => readFileSync(WORKFLOW, 'utf8');

  it('exists and is dispatch-only, never on push', () => {
    expect(existsSync(WORKFLOW), WORKFLOW).toBe(true);
    expect(body()).toContain('workflow_dispatch');
    expect(body()).not.toMatch(/on:\s*\n\s*push:/);
  });

  it('holds the model coordinate fixed and draws the key from an org secret', () => {
    expect(body()).toMatch(/LLM_MODEL:\s*deepseek-chat/);
    expect(body()).toMatch(/secrets\.DEEPSEEK_API_KEY/);
  });

  it('grades with our own judge and never masks a failing step', () => {
    expect(body()).toContain('bench:text2vis:judge');
    expect(body()).not.toMatch(/\|\|\s*true/);
    expect(body()).not.toMatch(/continue-on-error/);
  });

  it('calls the single-arm reading a single arm, not a paired comparison', () => {
    // Run 46279240493 graded only the LIDA figures, but the step was named "Grade both arms" and
    // its comment said "the two are scored on the same rows ... paired by construction". No rows
    // of ours were graded in that run, and the baseline it would be compared with is a different
    // instrument (glm-4.5v over the full corpus) — so a reader who believes the name would read a
    // paired delta that was never measured. The workflow must say what it actually did.
    const raw = readFileSync(WORKFLOW, 'utf8');
    expect(raw).not.toMatch(/Grade both arms/);
    expect(raw).not.toMatch(/paired by construction/);
    expect(raw).toMatch(/single arm/);
    // The one render/PNG pair it grades is the competitor's; there is no second judge invocation
    // against our own render artifact hiding in the same step.
    expect(raw).toMatch(/--render eval\/out\/text2vis-render-lida\.json/);
    expect(raw).not.toMatch(/--render eval\/out\/text2vis-render\.json/);
  });

  it('points the judge at the vision endpoint, not the writer endpoint it inherited', () => {
    // Run 46274748213 graded with glm-4.6v (zhipu) but inherited LLM_BASE_URL=https://api.deepseek.com/v1
    // from the job, so the zhipu key hit DeepSeek and every call returned 401. The chart writer and
    // the chart reader are different endpoints: the judge step must override BOTH the model name and
    // the base url, the way text2vis-judge.yml does, or the paired reading never happens.
    const raw = readFileSync(WORKFLOW, 'utf8');
    const judgeAt = raw.indexOf('pnpm bench:text2vis:judge');
    expect(judgeAt).toBeGreaterThan(-1);
    // The judge step's env block sits above the run; check the whole judge stage names the zhipu
    // base url, and that the vision model and key are named there too.
    const judgeStage = raw.slice(raw.lastIndexOf('env:', judgeAt) - 200, judgeAt);
    expect(judgeStage).toMatch(/JUDGE_ENDPOINT:\s*zhipu/);
    expect(judgeStage).toMatch(/LLM_MODEL:\s*glm-4\.6v/);
    expect(judgeStage).toMatch(/LLM_BASE_URL:\s*https:\/\/open\.bigmodel\.cn\/api\/paas\/v4/);
  });
});
