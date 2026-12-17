/** Демонстрационный адаптер AgentArena (#687/#928), без токенов и рабочего репозитория OCW. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const CLI_NAME = '@agentarena/cli';
const CLI_VERSION = '0.2.1';
const CASE_DIR = path.join(import.meta.dirname, '..', 'cases', 'agentarena');
const CASE_FILES = ['package.json', 'src/index.js', 'src/math.js'];
const AGENTS = ['demo-fast', 'demo-thorough'];
const MAX_OUTPUT = 1024 * 1024;

export const meta = {
  id: 'agentarena',
  name: 'AgentArena',
  description: 'Два demo-агента на поставляемом арифметическом кейсе; без OpenCode и реального провайдера.',
};

/** Требуем явный локально установленный CLI, не ищем программы в PATH и не скачиваем во время запуска. */
function resolveAgentarenaBin() {
  const configured = process.env.AGENTARENA_BIN;
  if (!configured || !path.isAbsolute(configured)) {
    throw new Error(`Укажите абсолютный AGENTARENA_BIN для установленного ${CLI_NAME}@${CLI_VERSION}`);
  }
  let bin;
  let metadata;
  try {
    bin = fs.realpathSync(configured);
    const root = path.dirname(path.dirname(bin));
    metadata = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (
      metadata.name !== CLI_NAME ||
      metadata.version !== CLI_VERSION ||
      !fs.statSync(bin).isFile() ||
      typeof metadata.bin?.agentarena !== 'string' ||
      path.resolve(root, metadata.bin.agentarena) !== bin
    )
      throw new Error('incompatible package');
  } catch {
    throw new Error(`AGENTARENA_BIN должен указывать на bin из ${CLI_NAME}@${CLI_VERSION}`);
  }
  return bin;
}

function copyBundledFile(source, target) {
  if (!fs.lstatSync(source).isFile()) throw new Error('В фикстуре ожидается обычный файл');
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
}

function childEnvironment(workRoot) {
  const home = path.join(workRoot, 'home');
  const tmp = path.join(workRoot, 'tmp');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(tmp, { mode: 0o700 });
  // Не наследуем process.env/ctx.env, даже если операция запущена не через gateway.
  return {
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    LANG: 'C',
    TZ: 'UTC',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };
}

function runCommand(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let count = 0;
    let limit = '';
    function stop(why) {
      if (limit) return;
      limit = why;
      child.kill('SIGKILL');
    }
    function collect(chunk) {
      count += chunk.length;
      if (count > MAX_OUTPUT) stop('превышен лимит вывода');
    }
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => stop('превышен таймаут'), timeoutMs);
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('не удалось запустить команду'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (limit) reject(new Error(limit));
      else resolve(code);
    });
  });
}

function readSummary(repoDir) {
  const runs = path.join(repoDir, '.agentarena', 'runs');
  if (!fs.existsSync(runs)) return null;
  const entries = fs.readdirSync(runs, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (entries.length !== 1) return null;
  const summary = path.join(runs, entries[0].name, 'summary.json');
  if (!fs.existsSync(summary)) return null;
  const stat = fs.lstatSync(summary);
  if (!stat.isFile() || stat.size > MAX_OUTPUT) throw new Error('Некорректный summary.json AgentArena');
  return JSON.parse(fs.readFileSync(summary, 'utf8'));
}

function adaptSummary(summary) {
  const results = summary?.results;
  if (
    !Array.isArray(results) ||
    results.length !== AGENTS.length ||
    results.some((r) => !Number.isFinite(r?.compositeScore) || r.compositeScore < 0 || r.compositeScore > 100)
  )
    throw new Error('Ожидались два числовых результата AgentArena');
  const score = Math.round((results.reduce((a, r) => a + r.compositeScore, 0) * 100) / results.length) / 100;
  const output = results
    .map((r, i) => {
      const j = Array.isArray(r.judgeResults) ? r.judgeResults : [];
      const label = [r.agentId, r.displayLabel].find((x) => AGENTS.includes(x)) ?? `вариант ${i + 1}`;
      const metrics = [
        ['durationMs', r.durationMs],
        ['tokens', r.tokenUsage],
        ['estimatedCostUsd', r.estimatedCostUsd],
      ].filter(([, value]) => Number.isFinite(value) && value >= 0);
      return (
        `${label}: score=${r.compositeScore}; judges=${j.filter((x) => x?.success === true).length}/${j.length}` +
        metrics.map(([key, value]) => `; ${key}=${value}`).join('')
      );
    })
    .join('\n');
  return { score, output };
}

export async function run(input, ctx = {}) {
  const { repoPath, agents, taskPackPath, timeoutMs } = input ?? {};
  if (
    repoPath !== 'repo' ||
    taskPackPath !== 'task-add-multiply.yaml' ||
    !Array.isArray(agents) ||
    agents.length !== AGENTS.length ||
    agents.some((a, i) => a !== AGENTS[i])
  )
    throw new Error('Разрешён только поставляемый demo-кейс с demo-fast и demo-thorough');

  const bin = resolveAgentarenaBin();
  const options = [120000, timeoutMs, ctx.timeoutMs].filter((n) => Number.isSafeInteger(n) && n > 0);
  const end = Date.now() + Math.min(...options);
  const remaining = () => {
    const ms = end - Date.now();
    if (ms <= 0) throw new Error('превышен таймаут');
    return ms;
  };
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-agentarena-')));
  try {
    const cwd = path.join(root, 'repo');
    const env = childEnvironment(root);
    for (const file of CASE_FILES) copyBundledFile(path.join(CASE_DIR, repoPath, file), path.join(cwd, file));

    const git = (args) => runCommand('git', args, { cwd, env, timeoutMs: remaining() });
    if (
      (await git(['init', '-q', '--template='])) !== 0 ||
      (await git(['add', '-A'])) !== 0 ||
      (await git(['-c', 'user.email=ocworker@localhost', '-c', 'user.name=OCWorker', 'commit', '-qm', 'fixture'])) !== 0
    )
      throw new Error('не удалось подготовить Git-фикстуру');

    copyBundledFile(path.join(CASE_DIR, taskPackPath), path.join(cwd, 'taskpack.yaml'));
    const code = await runCommand(
      process.execPath,
      [bin, 'run', '--repo', '.', '--task', 'taskpack.yaml', '--agents', AGENTS.join(',')],
      { cwd, env, timeoutMs: remaining() },
    );
    // Ненулевой код допустим у демо с непрошедшими judges, но только с результатом текущего прогона.
    const summary = readSummary(cwd);
    if (!summary) throw new Error(`AgentArena не записал summary.json (код: ${code})`);
    return adaptSummary(summary);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
