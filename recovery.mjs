import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { git, run } from './process.mjs';

/** Второй слот: у него своя agentHome, свой ключ и своя сессия OpenCode. */
export const SLOT_FREELLM = 'freellmapi';

/**
 * Домашний каталог слота: у FreeLLMAPI — отдельный (по умолчанию подкаталог общей agentHome),
 * у NVIDIA — общий. В нём живут HOME/XDG, .ssh и хранилище сессий OpenCode.
 */
export function slotAgentHome(config, provider) {
  if (provider !== SLOT_FREELLM) return config.agentHome;
  return path.resolve(config.freellmapiAgentHome ?? path.join(config.agentHome, SLOT_FREELLM));
}

/** Провайдер слота прошлой попытки: из её снимка конфигурации — у него своя agentHome и своя сессия. */
function attemptProvider(attempt) {
  try {
    const input = JSON.parse(fs.readFileSync(path.join(attempt.dir, 'input.json'), 'utf8'));
    return input.provider ?? input.config?.provider ?? null;
  } catch {
    return null;
  }
}

export async function verifyRecovery(project, recovery, provider = null) {
  // Продолжение нельзя переносить в другой слот: у слотов разные сессии OpenCode и разные ключи.
  if (provider && recovery.provider && recovery.provider !== provider)
    throw new Error(`Продолжение сессии слота ${recovery.provider} нельзя выполнять в слоте ${provider}`);
  if (!fs.existsSync(recovery.worktree)) throw new Error('Сохранённый worktree отсутствует; продолжение невозможно');
  const real = fs.realpathSync(recovery.worktree);
  if (fs.realpathSync(project.repo) === real)
    throw new Error('Сохранённый worktree совпадает с основной копией — продолжение невозможно');
  const listed = (await git(project.repo, 'worktree', 'list', '--porcelain')).stdout.split('\n');
  if (
    !listed.some(
      (line) => line.startsWith('worktree ') && fs.existsSync(line.slice(9)) && fs.realpathSync(line.slice(9)) === real,
    )
  )
    throw new Error('Сохранённый worktree не зарегистрирован в проекте');
  if ((await git(real, 'branch', '--show-current')).stdout.trim() !== recovery.branch)
    throw new Error('Ветка сохранённого worktree изменилась');
  if (!/^ses_[A-Za-z0-9]+$/.test(recovery.sessionId) || !/^[a-f0-9]{40,64}$/.test(recovery.base))
    throw new Error('Некорректная сессия или исходный коммит продолжения');
  await git(real, 'cat-file', '-e', `${recovery.base}^{commit}`);
  await git(real, 'merge-base', '--is-ancestor', recovery.base, 'HEAD');
}

export async function confirmSession(config, recovery, env = process.env) {
  // Сессия лежит в agentHome своего слота: у FreeLLMAPI — в отдельном, у NVIDIA — в общем.
  const home = slotAgentHome(config, recovery.provider ?? config.provider ?? null);
  const { stdout } = await run(
    config.opencode,
    ['session', 'list', '--standalone', '--format', 'json', '--max-count', '1000'],
    {
      cwd: recovery.worktree,
      timeout: 20000,
      env: {
        ...env,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local/share'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
      },
    },
  );
  const session = JSON.parse(stdout).find((s) => s.id === recovery.sessionId);
  if (!session) throw new Error('Сохранённая сессия OpenCode не найдена в проекте');
  if (fs.realpathSync(session.directory) !== fs.realpathSync(recovery.worktree))
    throw new Error('Сессия OpenCode принадлежит другому worktree');
}

export async function recoverAttempt(project, attempt, config) {
  if (!attempt) throw new Error('Нет предыдущей попытки для продолжения');
  let sessionId = attempt.recovery?.sessionId;
  try {
    const progress = JSON.parse(fs.readFileSync(path.join(attempt.dir, 'progress.json'), 'utf8'));
    if (typeof progress.sessionId === 'string' && /^ses_[A-Za-z0-9]+$/.test(progress.sessionId))
      sessionId = progress.sessionId;
  } catch {
    /* Старые попытки могли не сохранить progress.json. */
  }
  if (fs.existsSync(path.join(attempt.dir, 'output.log'))) {
    const lines = readline.createInterface({
      input: fs.createReadStream(path.join(attempt.dir, 'output.log')),
      crlfDelay: Infinity,
    });
    for await (const line of lines) {
      try {
        const event = JSON.parse(line);
        sessionId = event.sessionID ?? event.sessionId ?? event.session?.id ?? sessionId;
      } catch {
        /* Служебные строки журнала не являются событиями OpenCode. */
      }
    }
  }
  if (!sessionId) throw new Error('В журнале нет сессии OpenCode; используйте обычный retry');
  // Продолжение остаётся в слоте прошлой попытки: её worktree, ветка и сессия — одни и те же.
  const provider = attemptProvider(attempt);
  const recovery = {
    sessionId,
    worktree: attempt.worktree,
    branch: attempt.branch,
    base: attempt.recovery?.base ?? fs.readFileSync(path.join(attempt.dir, 'base.txt'), 'utf8').trim(),
    from: attempt.number,
    ...(provider ? { provider } : {}),
  };
  await verifyRecovery(project, recovery);
  await confirmSession(config, recovery);
  return recovery;
}
