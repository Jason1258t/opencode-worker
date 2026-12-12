import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readWorkerFile, readWorkerJson as readJson } from './worker-files.mjs';

const defaults = {
  timeout: 60,
  codeDir: '/opt/opencode-worker',
  controlDir: '/var/lib/ocworker/control',
  workerUser: 'ocworker',
  workerHome: '/var/lib/ocworker/agent',
  apiUrl: 'http://127.0.0.1:8790',
};

const updateScript = fileURLToPath(new URL('./update.sh', import.meta.url));
const unitName = 'ocw.service';
const revisionPattern = /^[0-9a-f]{40}$/i;
const summaryLimit = 20000;

/** Последние строки вывода команды: в результате не нужны бесконечные логи. */
function summary(text) {
  const value = String(text ?? '');
  return value.length > summaryLimit ? value.slice(-summaryLimit) : value;
}

/** Запуск команды без оболочки: аргументы нельзя случайно разобрать как shell-код. */
function runProcess(command, args, { cwd, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, ...result });
    };
    child.stdout?.on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-2000000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-200000);
    });
    child.on('error', (error) => finish({ code: null, signal: null, error }));
    child.on('close', (code, signal) => finish({ code, signal, error: null }));
  });
}

/** Значения KEY=value из worker.env; секреты не попадают в результат обновления. */
function readEnvironment(file, workerHome) {
  const result = {};
  if (!file || !fs.existsSync(file)) return result;
  for (const line of readWorkerFile(file, workerHome).split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = line.match(/^([A-Z_][A-Z_0-9]*)=(.*)$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
      value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
}

/** Отпечаток ключа: сам ключ не раскрывается, но его неизменность можно проверить. */
function keyFingerprint(key) {
  if (typeof key !== 'string' || !key) return null;
  return `sha256:${createHash('sha256').update(key).digest('hex')}`;
}

/** Текущий UID и сведения о пользователе worker. */
function workerIdentity(workerUser) {
  const result = runProcess('id', ['-u', workerUser]);
  return result;
}

/**
 * Команда от пользователя worker: его systemd user manager доступен через
 * XDG_RUNTIME_DIR и DBUS_SESSION_BUS_ADDRESS. Без root используется sudo -u.
 */
async function runAsWorker(command, args, { workerUser, workerHome, workerUid, root, useSudo, cwd }) {
  const workerEnv = [
    `HOME=${workerHome}`,
    `XDG_CONFIG_HOME=${path.join(workerHome, '.config')}`,
    `XDG_DATA_HOME=${path.join(workerHome, '.local', 'share')}`,
    `XDG_RUNTIME_DIR=/run/user/${workerUid}`,
    `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${workerUid}/bus`,
    'PATH=/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin',
  ];
  if (root) {
    const result = await runProcess('runuser', ['-u', workerUser, '--', 'env', ...workerEnv, command, ...args], {
      cwd,
    });
    if (result.error?.code === 'ENOENT') {
      throw new Error(`Нет runuser: нельзя выполнить команду от пользователя ${workerUser}`);
    }
    return result;
  }
  if (!useSudo) throw new Error('Проверка user service требует root или sudo');
  const result = await runProcess('sudo', ['-n', '-u', workerUser, 'env', ...workerEnv, command, ...args], { cwd });
  if (result.error?.code === 'ENOENT') throw new Error('Нет sudo: проверка worker требует root или sudo');
  return result;
}

/** Состояние объявленного user unit ocw.service. */
async function readUnitState({ workerUser, workerHome, workerUid, root, useSudo }) {
  const options = { workerUser, workerHome, workerUid, root, useSudo };
  const shown = await runAsWorker(
    'systemctl',
    ['--user', 'show', unitName, '--no-pager', '--property=LoadState', '--property=ActiveState', '--property=SubState'],
    options,
  );
  if (shown.error) throw new Error(`Не удалось проверить ${unitName}: ${shown.error.message}`);
  if (shown.code !== 0) {
    throw new Error(
      `Не удалось проверить ${unitName}: ${(shown.stderr || shown.stdout).trim() || `код ${shown.code}`}`,
    );
  }
  const state = { loadState: null, activeState: null, subState: null, isActive: null };
  for (const line of shown.stdout.split(/\r?\n/)) {
    const match = line.match(/^([^=]+)=(.*)$/);
    if (!match) continue;
    if (match[1] === 'LoadState') state.loadState = match[2];
    if (match[1] === 'ActiveState') state.activeState = match[2];
    if (match[1] === 'SubState') state.subState = match[2];
  }
  const active = await runAsWorker('systemctl', ['--user', 'is-active', unitName], options);
  if (active.error) throw new Error(`Не удалось проверить активность ${unitName}: ${active.error.message}`);
  state.isActive = active.code === 0 && active.stdout.trim() === 'active';
  return state;
}

/** Ключ NVIDIA из worker.env либо из учётных данных OpenCode. */
async function readNvidiaKey({ config, workerUser, workerHome, workerUid, root, useSudo }) {
  const environmentFile = config.environmentFile ?? path.join(workerHome, '.config', 'tfc', 'worker.env');
  const environment = readEnvironment(environmentFile, workerHome);
  if (environment.NVIDIA_API_KEY) return environment.NVIDIA_API_KEY;
  const opencode = config.opencode ?? '/opt/ocw-tools/bin/opencode';
  const exported = await runAsWorker(opencode, ['auth', 'export', '--standalone'], {
    workerUser,
    workerHome,
    workerUid,
    root,
    useSudo,
    cwd: workerHome,
  });
  if (exported.error || exported.code !== 0) return null;
  try {
    const entries = JSON.parse(exported.stdout);
    const entry = entries.find((item) => item?.integrationID === 'nvidia' && item?.active !== false);
    return typeof entry?.value?.key === 'string' && entry.value.key ? entry.value.key : null;
  } catch {
    return null;
  }
}

/** Снимок настроек модели и ключа до или после обновления. */
async function captureModelState({ configFile, workerUser, workerHome, workerUid, root, useSudo }) {
  const config = readJson(configFile, 'config.json worker', workerHome);
  const key = await readNvidiaKey({ config, workerUser, workerHome, workerUid, root, useSudo });
  return {
    config,
    model: {
      model: typeof config.model === 'string' ? config.model : '',
      modelSource: typeof config.modelSource === 'string' ? config.modelSource : '',
      modelTier: typeof config.modelTier === 'string' ? config.modelTier : '',
      providerKeyFingerprint: keyFingerprint(key),
    },
  };
}

/**
 * Адрес API для обновления: явный параметр, затем `url` клиентского файла воркера (тот же адрес, что у CLI);
 * loopback — только запасной вариант. Константой его не подменяют: демон может слушать адрес Tailscale.
 */
export function updateApiUrl(options, client) {
  return options.apiUrl ?? client.url ?? defaults.apiUrl;
}

/** GET /status с Bearer-токеном. */
async function readStatus(apiUrl, token, timeoutMs) {
  const address = new URL(apiUrl);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) {
    throw new Error('Неверный apiUrl');
  }
  address.pathname = `${address.pathname.replace(/\/$/, '')}/status`;
  let response;
  try {
    response = await fetch(address, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`API /status недоступен (${address.origin}): ${error.message}`);
  }
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`API /status вернул HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new Error(`API /status вернул неверный JSON: ${error.message}`);
  }
}

function sameModelState(before, after) {
  return (
    before.model === after.model &&
    before.modelSource === after.modelSource &&
    before.modelTier === after.modelTier &&
    before.providerKeyFingerprint === after.providerKeyFingerprint
  );
}

function failureText(result) {
  return (result.stderr || result.stdout).trim().slice(-2000);
}

/**
 * Обновить worker до полного SHA. Модуль вызывает update.sh с root-правами,
 * затем отдельно подтверждает готовность API, установленную ревизию и неизменность
 * модели с ключом провайдера.
 */
export async function update(options = {}) {
  return selfUpdate(options);
}

/**
 * Самостоятельное обновление worker: запускает установку обновления тем же
 * update.sh, что и внешний координатор. Вызывается отдельной root-службой updater с sudo:false. Ручной вызов модуля
 * владельцем тоже требует root/sudo для замены каталога кода;
 * без sudo возвращает понятную ошибку, которую может исправить владелец.
 */
export async function selfUpdate(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Нужны параметры обновления');
  }
  if (typeof options.revision !== 'string' || !revisionPattern.test(options.revision)) {
    throw new Error('revision должен быть полным 40-значным SHA коммита (0-9a-f)');
  }
  const revision = options.revision.toLowerCase();
  const timeout = options.timeout ?? defaults.timeout;
  if (!Number.isInteger(timeout) || timeout <= 0)
    throw new Error('timeout должен быть целым положительным числом секунд');
  if (options.sudo !== undefined && typeof options.sudo !== 'boolean') throw new Error('sudo должен быть boolean');
  const useSudo = options.sudo ?? true;

  const startedMs = Date.now();
  const workerUser = options.workerUser ?? defaults.workerUser;
  const workerHome = path.resolve(options.workerHome ?? defaults.workerHome);
  const codeDir = path.resolve(options.codeDir ?? defaults.codeDir);
  const controlDir = path.resolve(options.controlDir ?? defaults.controlDir);
  const tokenFile = path.resolve(options.tokenFile ?? path.join(workerHome, '.config', 'ocw', 'client.json'));
  const configFile = path.join(workerHome, '.config', 'ocw', 'config.json');
  const result = {
    ok: false,
    revision,
    timeout,
    codeDir,
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: undefined,
    durationMs: undefined,
    pausedBefore: null,
    pausedAfter: null,
    revisionVerified: false,
    apiReady: false,
    unitState: {
      name: unitName,
      loadState: null,
      activeState: null,
      subState: null,
      isActive: null,
      before: null,
      after: null,
    },
    modelBefore: null,
    modelAfter: null,
    modelUnchanged: null,
    workerBefore: null,
    stdout: '',
    stderr: '',
    error: undefined,
  };

  const finish = (error) => {
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - startedMs;
    if (error) result.error = error instanceof Error ? error.message : String(error);
    return result;
  };

  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const root = uid === 0;
    if (!useSudo && !root) {
      throw new Error('Обновление требует root / sudo: текущий пользователь не root, а sudo отключён');
    }
    if (useSudo) {
      const sudo = await runProcess('sudo', ['--version']);
      if (sudo.error?.code === 'ENOENT') {
        throw new Error('Обновление требует root / sudo: команда sudo не найдена');
      }
      if (sudo.error || sudo.code !== 0) {
        throw new Error(
          `Обновление требует root / sudo: sudo недоступен — ${sudo.error?.message ?? failureText(sudo)}`,
        );
      }
    }
    if (!fs.existsSync(updateScript)) throw new Error(`Не найден update.sh: ${updateScript}`);

    const client = readJson(tokenFile, 'клиентский файл', workerHome);
    if (typeof client.token !== 'string' || !client.token)
      throw new Error(`В клиентском файле нет token: ${tokenFile}`);
    const apiUrl = updateApiUrl(options, client);
    const identity = await workerIdentity(workerUser);
    if (identity.error || identity.code !== 0) {
      throw new Error(
        `Пользователь worker не найден: ${workerUser} — ${identity.error?.message ?? failureText(identity)}`,
      );
    }
    const workerUid = identity.stdout.trim();

    const before = await captureModelState({
      configFile,
      workerUser,
      workerHome,
      workerUid,
      root,
      useSudo,
    });
    result.modelBefore = before.model;
    result.pausedBefore = null;

    const unitBefore = await readUnitState({ workerUser, workerHome, workerUid, root, useSudo });
    result.unitState.before = unitBefore;
    Object.assign(result.unitState, unitBefore);
    if (!unitBefore.loadState || unitBefore.loadState === 'not-found') {
      throw new Error(`User unit ${unitName} не объявлен: LoadState=${unitBefore.loadState ?? 'неизвестно'}`);
    }
    if (!unitBefore.isActive) throw new Error(`User unit ${unitName} не активна`);

    const statusBefore = await readStatus(apiUrl, client.token, timeout * 1000);
    result.pausedBefore = Boolean(statusBefore.paused);
    result.workerBefore = {
      running: Boolean(statusBefore.running),
      waiting: Number(statusBefore.waiting ?? 0),
      stopping: Boolean(statusBefore.stopping),
    };
    if (statusBefore.stopping) throw new Error('Worker уже останавливается: обновление не начато');
    // Текущая попытка допустима: update.sh перезапускает только API, а агент работает в отдельном unit.

    const scriptArgs = [
      'bash',
      updateScript,
      '--revision',
      revision,
      '--timeout',
      String(timeout),
      '--code-dir',
      codeDir,
      '--control-dir',
      controlDir,
      '--worker-user',
      workerUser,
      '--worker-home',
      workerHome,
      '--api-url',
      apiUrl,
      '--token-file',
      tokenFile,
    ];
    const updateResult = useSudo
      ? await runProcess('sudo', ['-n', ...scriptArgs], { cwd: path.dirname(updateScript) })
      : await runProcess('bash', scriptArgs.slice(1), { cwd: path.dirname(updateScript) });
    result.stdout = summary(updateResult.stdout);
    result.stderr = summary(updateResult.stderr);
    if (updateResult.error) {
      throw new Error(`Не удалось запустить update.sh через sudo: ${updateResult.error.message}`);
    }
    if (updateResult.code !== 0) {
      throw new Error(
        `update.sh завершился с кодом ${updateResult.code}${updateResult.signal ? ` (${updateResult.signal})` : ''}: ${failureText(updateResult) || 'нет вывода'}`,
      );
    }

    const revisionFile = path.join(codeDir, 'REVISION');
    let installedRevision = '';
    try {
      installedRevision = fs.readFileSync(revisionFile, 'utf8').trim().toLowerCase();
    } catch (error) {
      throw new Error(`Не удалось прочитать ${revisionFile}: ${error.message}`);
    }
    result.revisionVerified = installedRevision === revision;
    if (!result.revisionVerified) {
      throw new Error(`Установленная ревизия не совпала: ${installedRevision || '—'} вместо ${revision}`);
    }

    const statusAfter = await readStatus(apiUrl, client.token, timeout * 1000);
    result.apiReady = true;
    result.pausedAfter = Boolean(statusAfter.paused);
    if (result.pausedAfter !== result.pausedBefore) {
      throw new Error(
        `Состояние паузы не восстановлено: до ${result.pausedBefore ? 'включена' : 'выключена'}, после ${result.pausedAfter ? 'включена' : 'выключена'}`,
      );
    }

    const after = await captureModelState({
      configFile,
      workerUser,
      workerHome,
      workerUid,
      root,
      useSudo,
    });
    result.modelAfter = after.model;
    result.modelUnchanged = sameModelState(before.model, after.model);
    if (!result.modelUnchanged) {
      throw new Error('Во время обновления изменились модель, modelSource, modelTier или ключ NVIDIA');
    }

    const unitAfter = await readUnitState({ workerUser, workerHome, workerUid, root, useSudo });
    result.unitState.after = unitAfter;
    Object.assign(result.unitState, unitAfter);
    if (!unitAfter.isActive) throw new Error(`После обновления user unit ${unitName} не активна`);

    result.ok = true;
    return finish();
  } catch (error) {
    return finish(error);
  }
}
