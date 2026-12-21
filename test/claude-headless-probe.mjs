import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MAX_OUTPUT = 2 * 1024 * 1024;
const MAX_PROMPT = 16 * 1024;
const MODEL = 'claude-haiku-4-5';
const MOCK_KEY = 'ocw-local-fixture-not-a-credential';

// Explicit local test seam. Not a production provider or a replacement for OS isolation.
export async function runClaudeHeadlessProbe({ binary, baseUrl, prompt, signal, timeoutMs = 20_000 }) {
  const url = new URL(baseUrl);
  const localUrl = `http://127.0.0.1:${url.port}/`;
  if (!url.port || url.href !== localUrl || !path.isAbsolute(binary)) throw new Error('invalid-probe-endpoint');
  if (typeof prompt !== 'string' || !prompt.length || Buffer.byteLength(prompt) > MAX_PROMPT)
    throw new Error('invalid-probe-prompt');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('invalid-probe-timeout');
  if (signal?.aborted) throw new Error('claude-probe-aborted');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-claude-probe-'));
  try {
    const result = await collect({ binary, home, baseUrl: url.origin, prompt, signal, timeoutMs });
    const files = await fs.readdir(home, { recursive: true });
    if (files.some((file) => file.startsWith('projects/') && file.endsWith('.jsonl'))) {
      throw new Error('claude-probe-unexpected-transcript');
    }
    return result;
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

function collect({ binary, home, baseUrl, prompt, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('claude-probe-aborted'));
    const child = spawn(
      binary,
      [
        '-p',
        '--input-format',
        'text',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--tools',
        '',
        '--restricted',
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--model',
        MODEL,
        '--max-turns',
        '1',
      ],
      {
        cwd: home,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: '/usr/bin:/bin',
          HOME: home,
          CLAUDE_CONFIG_DIR: home,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_UPDATES: '1',
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: MOCK_KEY,
        },
      },
    );
    let failure;
    let killTimer;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const chunks = [];
    function kill(groupSignal) {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, groupSignal);
      } catch {
        // The group may already have exited.
      }
    }
    function stop(code) {
      if (failure) return;
      failure = code;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 250);
    }
    const timer = setTimeout(() => stop('claude-probe-timeout'), timeoutMs);
    const abort = () => stop('claude-probe-aborted');
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => stop('claude-probe-spawn-error'));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_OUTPUT) stop('claude-probe-output-limit');
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_OUTPUT) stop('claude-probe-output-limit');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (failure) return reject(new Error(failure));
      try {
        resolve(parseResult(Buffer.concat(chunks).toString('utf8'), code));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(prompt, 'utf8');
  });
}

function parseResult(stdout, exitCode) {
  let records;
  try {
    records = stdout
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    throw new Error('claude-probe-invalid-output');
  }
  const results = records.filter((row) => row?.type === 'result');
  if (results.length !== 1) throw new Error('claude-probe-result-count');
  const [result] = results;
  if (exitCode !== 0 || result.is_error !== false || result.subtype !== 'success') {
    throw new Error('claude-probe-reported-error');
  }
  const u = result.usage;
  if (
    typeof result.result !== 'string' ||
    !result.result ||
    !Number.isSafeInteger(u?.input_tokens) ||
    !Number.isSafeInteger(u?.output_tokens) ||
    u.input_tokens < 0 ||
    u.output_tokens < 0
  ) {
    throw new Error('claude-probe-invalid-result');
  }
  return { text: result.result, inputTokens: u.input_tokens, outputTokens: u.output_tokens };
}
