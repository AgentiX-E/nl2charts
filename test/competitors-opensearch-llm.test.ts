/**
 * The OpenSearch-SQL adapter never actually ran: runs 46274770789, 46458968758, 46475719032 and
 * 46520505751 all died. The last one logged 346x `AttributeError: 'NoneType' object has no
 * attribute 'get_ans'` — every node's `model_chose(...)` returned None. These tests execute the
 * *real* pinned model.py with the *real* adapter patch applied, against a local HTTP server that
 * speaks the OpenAI chat-completions shape. That is a real socket, a real JSON round-trip and the
 * real patched code path — no stubbed `get_ans`, no mocked return value. It is the cheapest way to
 * pin the contract before a dispatch spends a 55-minute BGE index and a thousand model calls.
 *
 * Four defects are pinned here; each was observed in a real log or a local reproduction:
 *   1. run_main.sh writes `"engine": "'${engine1}'"`, so config["engine"] is quote-wrapped and
 *      `deepseek-chat` is not the exact `deepseek` that model_chose special-cases -> None.
 *   2. the patched request posted to the bare base url `https://api.deepseek.com/v1` (log: path
 *      `/v1`), not the `/v1/chat/completions` endpoint the OpenAI-compatible API serves.
 *   3. Authorization was the bare key; DeepSeek requires `Bearer <key>`.
 *   4. candidate_generate asks for `n=21, single=False`; DeepSeek has no batched `n`, so the
 *      adapter must fan out into n single calls and reassemble `choices` or the 21-vote collapses.
 */
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const PATCH = join(ROOT, 'eval/competitors/patches/opensearch-sql-deepseek.patch');
const FIXTURE = join(ROOT, 'test/fixtures/opensearch-pinned-model.py');

interface Captured {
  path: string;
  authorization: string | undefined;
  body: Record<string, any>;
}

/** Apply the shipped patch to a fresh copy of the pinned model.py in a temp tree. */
function patchedTree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oss-llm-'));
  mkdirSync(join(dir, 'src/llm'), { recursive: true });
  copyFileSync(FIXTURE, join(dir, 'src/llm/model.py'));
  const out = execFileSync('patch', ['-p1', '-i', PATCH], { cwd: dir, encoding: 'utf8' });
  expect(out, 'the shipped patch must apply cleanly to the pinned model.py').toMatch(/patching file src\/llm\/model\.py/);
  return dir;
}

/**
 * Load the patched module with the pinned module's two imports stubbed. Stubbing `dashscope` and
 * `torch` is not mocking the code under test: neither is on the request path we exercise, and the
 * real environment installs both. It only keeps this unit fast and offline.
 */
function loadPatched(dir: string): any {
  const stub = `
import sys, types, importlib.util
for name in ("dashscope", "torch"):
    sys.modules[name] = types.ModuleType(name)
logger = types.ModuleType("runner.logger")
logger.Logger = lambda: types.SimpleNamespace(log_conversation=lambda *a: None)
runner = types.ModuleType("runner"); runner.logger = logger
sys.modules["runner"] = runner; sys.modules["runner.logger"] = logger
prompts = types.ModuleType("llm.prompts")
prompts.prompts_fewshot_parse = lambda: types.SimpleNamespace(parse_fewshot="")
llm = types.ModuleType("llm"); llm.prompts = prompts
sys.modules["llm"] = llm; sys.modules["llm.prompts"] = prompts
spec = importlib.util.spec_from_file_location("osmodel", "${dir}/src/llm/model.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
`;
  return JSON.parse(
    execFileSync('python3', ['-c', `${stub}\nimport json; print(json.dumps({"chose": m.model_chose("generate_db_schema", "'deepseek-chat'") is not None}))`], {
      encoding: 'utf8',
    }),
  );
}

function startServer(captured: Captured[]): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        captured.push({ path: req.url ?? '', authorization: req.headers.authorization, body });
        const n = Math.max(1, body.n ?? 1);
        const choices = Array.from({ length: n }, (_, i) => ({ message: { content: `answer-${i}` } }));
        const payload = JSON.stringify({
          choices,
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(payload);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') throw new Error('no ephemeral port');
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('the OpenSearch-SQL adapter addresses DeepSeek correctly', () => {
  it('ships the pinned model.py fixture the patch is written against', () => {
    expect(existsSync(FIXTURE), FIXTURE).toBe(true);
    expect(readFileSync(FIXTURE, 'utf8')).toContain('def model_chose');
  });

  it('routes the quote-wrapped deepseek-chat engine to a real requester, not None', () => {
    const dir = patchedTree();
    try {
      expect(loadPatched(dir).chose).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the adapter request shape on a real local HTTP endpoint', () => {
  it('posts to /chat/completions with a Bearer key and returns single content', async () => {
    const dir = patchedTree();
    const captured: Captured[] = [];
    const { server, url } = await startServer(captured);
    try {
      const stub = `
import sys, types, importlib.util, os
for name in ("dashscope", "torch"):
    sys.modules[name] = types.ModuleType(name)
logger = types.ModuleType("runner.logger")
logger.Logger = lambda: types.SimpleNamespace(log_conversation=lambda *a: None)
runner = types.ModuleType("runner"); runner.logger = logger
sys.modules["runner"] = runner; sys.modules["runner.logger"] = logger
prompts = types.ModuleType("llm.prompts")
prompts.prompts_fewshot_parse = lambda: types.SimpleNamespace(parse_fewshot="")
llm = types.ModuleType("llm"); llm.prompts = prompts
sys.modules["llm"] = llm; sys.modules["llm.prompts"] = prompts
os.environ["OPENAI_BASE_URL"] = "${url}/v1"
os.environ["LLM_MODEL"] = "deepseek-chat"
os.environ["OPENAI_API_KEY"] = "test-key"
spec = importlib.util.spec_from_file_location("osmodel", "${dir}/src/llm/model.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
model = m.model_chose("generate_db_schema", "'deepseek-chat'")
print(model.get_ans("hello", temperature=0.0, n=1, single=True))
`;
      const { stdout } = await execFileAsync('python3', ['-c', stub], { encoding: 'utf8' });
      const out = stdout.trim();
      expect(out).toBe('answer-0');
      expect(captured.length).toBe(1);
      const first = captured[0]!;
      expect(first.path).toBe('/v1/chat/completions');
      expect(first.authorization).toBe('Bearer test-key');
      expect(first.body.model).toBe('deepseek-chat');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fans out n=21 into 21 single calls and returns 21 choices for the vote', async () => {
    const dir = patchedTree();
    const captured: Captured[] = [];
    const { server, url } = await startServer(captured);
    try {
      const stub = `
import sys, types, importlib.util, os, json
for name in ("dashscope", "torch"):
    sys.modules[name] = types.ModuleType(name)
logger = types.ModuleType("runner.logger")
logger.Logger = lambda: types.SimpleNamespace(log_conversation=lambda *a: None)
runner = types.ModuleType("runner"); runner.logger = logger
sys.modules["runner"] = runner; sys.modules["runner.logger"] = logger
prompts = types.ModuleType("llm.prompts")
prompts.prompts_fewshot_parse = lambda: types.SimpleNamespace(parse_fewshot="")
llm = types.ModuleType("llm"); llm.prompts = prompts
sys.modules["llm"] = llm; sys.modules["llm.prompts"] = prompts
os.environ["OPENAI_BASE_URL"] = "${url}/v1"
os.environ["LLM_MODEL"] = "deepseek-chat"
os.environ["OPENAI_API_KEY"] = "test-key"
spec = importlib.util.spec_from_file_location("osmodel", "${dir}/src/llm/model.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
model = m.model_chose("candidate_generate", "'deepseek-chat'")
choices = model.get_ans("hello", temperature=0.7, n=21, single=False)
print(json.dumps([c["message"]["content"] for c in choices]))
`;
      const { stdout } = await execFileAsync('python3', ['-c', stub], { encoding: 'utf8' });
      const out = JSON.parse(stdout.trim());
      expect(Array.isArray(out)).toBe(true);
      expect(out.length).toBe(21);
      expect(captured.length).toBe(21);
      expect(captured.every((c) => c.body.n === 1)).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the fail-fast preflight runs before the expensive BGE index', () => {
  const RUNNER = readFileSync(join(ROOT, '.github/competitors/opensearch-sql.sh'), 'utf8');
  const PREFLIGHT_PATH = join(ROOT, '.github/competitors/opensearch-preflight.py');

  it('ships a standalone preflight script', () => {
    expect(existsSync(PREFLIGHT_PATH), PREFLIGHT_PATH).toBe(true);
  });

  it('invokes the preflight before the BGE model is fetched', () => {
    const preflightAt = RUNNER.indexOf('opensearch-preflight.py');
    const bgeAt = RUNNER.indexOf('SentenceTransformer(');
    expect(preflightAt).toBeGreaterThan(-1);
    expect(bgeAt).toBeGreaterThan(-1);
    expect(preflightAt).toBeLessThan(bgeAt);
  });

  it('pins model_chose, single-choice and n fan-out in the preflight', () => {
    const text = readFileSync(PREFLIGHT_PATH, 'utf8');
    expect(text).toContain('model_chose(');
    expect(text).toContain('single=True');
    expect(text).toContain('single=False');
    expect(text).toContain('return 1'); // fails closed, never masks a broken adapter
  });
});
