import { openQuotaSession } from './quota-opencode.mjs';
import { memoryReplay } from './interruption-recovery.mjs';
/** Приватный сервер OpenCode по штатному stdio lease; CLI сохраняет выполнение и headless permissions. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCodeTree } from './opencode-tree.mjs';

/** Подтверждение завершения сервером: ненулевой код CLI сам по себе успехом не считается. */
export function confirmedExecution({ exit, sessionId, startedAt, evidence, errorEvent, failure }) {
  if (exit?.code !== 1 || exit.signal || errorEvent || failure || !Number.isFinite(startedAt)) return false;
  const root = evidence?.root;
  return (
    root?.id === sessionId &&
    root.outcome === 'succeeded' &&
    Number.isFinite(root.idleAt) &&
    root.idleAt >= startedAt &&
    evidence.childrenIdle === true
  );
}

/** Время API бывает числом миллисекунд или ISO-строкой. Неизвестное время не подтверждает завершение. */
function idleTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/** SSE с многострочным data и ограниченным кадром, без накопления сырого provider payload. */
export async function readSSE(body, accept, overflow = () => {}, strict = false) {
  const decoder = new TextDecoder('utf-8', { fatal: strict });
  let buffer = '',
    dropping = false;
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (dropping || frame.length > 2 * 1024 * 1024) {
        dropping = false;
        overflow();
        continue;
      }
      const data = frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) {
        try {
          accept(JSON.parse(data));
        } catch (e) {
          if (strict || !(e instanceof SyntaxError)) throw e;
        }
      }
    }
    if (buffer.length > 2 * 1024 * 1024) {
      buffer = buffer.slice(-3);
      dropping = true;
    }
  }
  if (strict && (dropping || (buffer + decoder.decode()).trim())) throw new Error('Оборванный кадр журнала');
}

// OpenCode 2.1 публикует MCP внутри execute. Состав каталога фиксируется в начале шага.
export const readInstructions = `Для чтения сборки используй execute. Собирай цепочку в один вызов, например:
return await tools["tfc-pack-read"].code({code:'const tags=async id=>(await tags_of({id})).items;const a=await tags("minecraft:iron_ingot"),b=await tags("minecraft:gold_ingot");return a.filter(t=>b.includes(t))'})
Функции чтения глобальны только внутри строки code. Сигнатуры при необходимости — code({code:""}). Не вызывай pack_code. Запись и dev вызывай отдельными инструментами.`;

export function readProfile(project, attempt, env, server, { installedScripts = false } = {}) {
  if (
    project !== 'tfc-plans' ||
    attempt.pilot ||
    attempt.ordinaryAdmission ||
    attempt.recovery ||
    env.OPENCODE_CONFIG_CONTENT ||
    env.OCW_READ_CODE_ONLY === '0'
  )
    return null;
  if (
    server?.type !== 'local' ||
    server.enabled === false ||
    JSON.stringify(server.command) !==
      JSON.stringify(
        installedScripts ? ['node', 'scripts/run.mjs', 'mcp/server-read.mjs'] : ['node', 'scripts/mcp/server-read.mjs'],
      )
  )
    return null;
  // В inline-конфигурации OpenCode 2.1 нужен плоский mcp, в проектном файле — mcp.servers.
  return JSON.stringify({
    mcp: {
      'tfc-pack-read': {
        type: 'local',
        command: server.command,
        environment: { ...server.environment, TFC_CODE_ONLY: '1' },
      },
    },
  });
}

export async function waitForRead(request, cwd, timeout = 8000) {
  const signal = AbortSignal.timeout(timeout);
  try {
    while (!signal.aborted) {
      const response = await request('/api/mcp', {
        signal,
        headers: { 'x-opencode-directory': encodeURIComponent(cwd) },
      });
      const state = response.data?.find((s) => s.name === 'tfc-pack-read')?.status?.status;
      if (state === 'connected') return true;
      if (state === 'failed' || state === 'disabled') return false;
      await delay(150, undefined, { signal });
    }
  } catch {
    /* Старые версии API и недоступный MCP не блокируют запуск агента. */
  }
  return false;
}

export async function startOpenCodeSession({
  quota,
  command,
  cwd,
  env,
  title,
  sessionId,
  emit,
  onNativeEvent,
  onUsage,
  onGeneration,
  redact,
  secrets,
  identity,
  delegation,
  diagnostic,
  warmRead = false,
  childIdleTimeoutMs = 600000,
}) {
  const password = randomBytes(32).toString('base64url');
  const monitor = quota ? await openQuotaSession(quota, env) : null;
  const childEnv = { ...(monitor?.env ?? env), OPENCODE_PASSWORD: password };
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  let server;
  try {
    server = spawn(command, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    await monitor?.close();
    throw error;
  }
  // Пароль/Basic используются только в этом процессе, в журнал не передаются ни URL auth, ни окружение.
  let exited = false;
  server.on('exit', () => {
    exited = true;
  });
  server.stdin.on('error', () => {});
  server.stderr.resume();
  const lines = readline.createInterface({ input: server.stdout, crlfDelay: Infinity });
  let closed = false,
    liveController,
    replayController,
    flushTimer,
    replayTimer,
    liveLoop;
  let url,
    projection,
    replayBusy = false,
    failure = null,
    terminalEvidence = null;
  const interventions = new Set();
  const headers = { Authorization: authorization, 'Content-Type': 'application/json' };
  const stop = async () => {
    if (closed) return;
    closed = true;
    clearInterval(flushTimer);
    clearInterval(replayTimer);
    liveController?.abort();
    replayController?.abort();
    await Promise.allSettled([...interventions]);
    projection?.flush();
    projection?.close();
    // EOF lease штатно останавливает сервер даже при внезапном завершении runner.
    server.stdin.end();
    if (!exited && server.pid) {
      await Promise.race([
        new Promise((resolve) => server.once('exit', resolve)),
        delay(3000, undefined, { ref: false }),
      ]);
      if (!exited) {
        server.kill('SIGTERM');
        await Promise.race([
          new Promise((resolve) => server.once('exit', resolve)),
          delay(2000, undefined, { ref: false }),
        ]);
        if (!exited) server.kill('SIGKILL');
      }
    }
    lines.close();
    await monitor?.close();
    await liveLoop;
  };
  const request = async (endpoint, options = {}) => {
    const response = await fetch(new URL(endpoint, url), {
      ...options,
      headers: { ...headers, ...options.headers },
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(20000)])
        : AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`OpenCode API: HTTP ${response.status}`);
    return response.json();
  };
  const overflow = () => {
    emit({
      v: 2,
      id: 'stream-overflow',
      k: 'error',
      t: Date.now(),
      text: 'Часть вывода превышает лимит потока. Подробности — в журнале OpenCode.',
      truncated: true,
    });
  };
  const replay = async (apply = true) => {
    if (closed || replayBusy) return;
    replayBusy = true;
    replayController = new AbortController();
    const timeout = setTimeout(() => replayController.abort(), 20000);
    try {
      await projection.replay(apply, replayController.signal);
      projection.flush();
    } finally {
      clearTimeout(timeout);
      replayBusy = false;
    }
  };
  try {
    url = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error('OpenCode server не сообщил готовность за 30 секунд')), 30000);
      const finish = (error, value) => {
        clearTimeout(timeout);
        server.off('error', onError);
        server.off('exit', onExit);
        lines.off('line', onLine);
        if (error) reject(error);
        else resolve(value);
      };
      const onError = () => finish(new Error('Не удалось запустить приватный сервер OpenCode'));
      const onExit = () => finish(new Error('OpenCode server завершился до готовности'));
      const onLine = (line) => {
        try {
          const value = new URL(JSON.parse(line).url);
          if (value.protocol !== 'http:' || value.hostname !== '127.0.0.1' || value.username || value.password)
            throw new Error();
          finish(null, value.href);
        } catch {
          finish(new Error('OpenCode server вернул некорректный loopback endpoint'));
        }
      };
      server.once('error', onError);
      server.once('exit', onExit);
      lines.on('line', onLine);
    });
    const serverInfo = await request('/api/info');
    const recovery = Boolean(sessionId);
    if (!sessionId) {
      const created = await request('/api/session', {
        method: 'POST',
        body: JSON.stringify({ title, location: { directory: cwd } }),
      });
      sessionId = created?.data?.id;
      if (typeof sessionId !== 'string' || !sessionId.startsWith('ses'))
        throw new Error('OpenCode server не создал сессию');
    }
    if (warmRead)
      diagnostic(
        (await waitForRead(request, cwd))
          ? 'MCP tfc-pack-read: подключён перед первым шагом'
          : 'MCP tfc-pack-read: подключение не подтверждено, доступен shell MCP',
      );
    projection = new OpenCodeTree({
      sessionId,
      emit,
      onUsage,
      onGeneration,
      observationVersion: serverInfo?.version ?? serverInfo?.data?.version ?? null,
      redact,
      secrets,
      identity: { ...identity, title },
      delegation,
      childIdleTimeoutMs,
      request,
      onStalled: ({ sessionId: stalledId, parentId, count, reason, timeoutMs }) => {
        const detail =
          reason === 'silence'
            ? `модель не выдаёт полезного вывода ${Math.round(timeoutMs / 60000)} мин`
            : `${count} ошибок модели подряд без успешного шага`;
        const message = `Сессия ${stalledId}: ${detail}. Автопродолжение остановлено; файлы сохранены.`;
        diagnostic(message);
        emit({ v: 2, id: `${stalledId}:stalled`, k: 'error', sessionID: stalledId, t: Date.now(), text: message });
        if (stalledId === sessionId) failure = new Error(message);
        const action = (async () => {
          try {
            const result = await request(`/api/session/${encodeURIComponent(stalledId)}/interrupt`, { method: 'POST' });
            if (!result.interrupted) return;
            if (parentId)
              await request(`/api/session/${encodeURIComponent(parentId)}/prompt`, {
                method: 'POST',
                body: JSON.stringify({
                  text: `${message} Не повторяй то же поручение той же модели. Проверь сохранённые изменения и используй другого доступного исполнителя в рамках разрешённых назначений либо заверши работу с причиной блокировки.`,
                }),
              });
          } catch {
            // Если адресная остановка недоступна, закрываем приватный сервер и сохраняем ошибку попытки.
            failure = new Error(message);
            diagnostic('Не удалось остановить повтор через API OpenCode; приватный сервер остановлен');
            server.stdin.end();
          }
        })();
        interventions.add(action);
        void action.finally(() => interventions.delete(action));
      },
      readLog: async (id, after, signal, accept) => {
        const endpoint = `/api/experimental/session/${encodeURIComponent(id)}/log?after=${after}&follow=false`;
        const response = await fetch(new URL(endpoint, url), { headers, signal });
        if (!response.ok) throw new Error(`OpenCode replay: HTTP ${response.status}`);
        await readSSE(response.body, accept, overflow);
      },
    });
    // История предыдущей попытки не переносится в новую; дальше cursor принадлежит только durable log.
    if (recovery) projection.boundary = Date.now();
    // Расход восстанавливается за всю сессию; boundary оставляет транскрипт только новой попытки.
    await replay(true);
    let firstResolve, firstReject;
    const ready = new Promise((resolve, reject) => {
      firstResolve = resolve;
      firstReject = reject;
    });
    liveLoop = (async () => {
      let first = true;
      while (!closed && !exited) {
        liveController = new AbortController();
        try {
          const response = await fetch(new URL('/api/event', url), { headers, signal: liveController.signal });
          if (!response.ok) throw new Error(`OpenCode live: HTTP ${response.status}`);
          if (first) {
            first = false;
            firstResolve();
          }
          await readSSE(
            response.body,
            (event) => {
              projection.accept(event);
              onNativeEvent?.(event);
            },
            overflow,
          );
          if (!closed) throw new Error('Поток OpenCode закрыт');
        } catch (e) {
          if (closed) break;
          if (first) {
            firstReject(e);
            break;
          }
          projection.liveLost();
          projection.activity('reconnecting');
          projection.flush();
          diagnostic('Поток OpenCode переподключается; готовые блоки восстанавливаются из журнала');
          await delay(1000);
          try {
            await replay();
          } catch {
            /* Следующая попытка или финальный replay восстановят durable данные. */
          }
        }
      }
    })();
    if (exited) throw new Error('OpenCode server завершился перед открытием потока');
    const readyTimeout = setTimeout(() => {
      firstReject(new Error('OpenCode server не открыл поток за 20 секунд'));
      liveController?.abort();
    }, 20000);
    const onEarlyExit = () => firstReject(new Error('OpenCode server завершился перед открытием потока'));
    server.once('exit', onEarlyExit);
    try {
      await ready;
    } finally {
      clearTimeout(readyTimeout);
      server.off('exit', onEarlyExit);
    }
    flushTimer = setInterval(() => {
      projection.flush();
      projection.checkSilence();
    }, 150);
    replayTimer = setInterval(() => {
      void replay().catch(() => diagnostic('Восстановление потока OpenCode временно недоступно'));
    }, 10000);
    return {
      url,
      env: childEnv,
      sessionId,
      get failure() {
        return failure;
      },
      get terminalEvidence() {
        return terminalEvidence;
      },
      /** Итог по сессиям дерева на момент вызова: runner пишет его в usage.json попытки. */
      usage: () => projection?.usageRows() ?? [],
      stop,
      async interruptForMemory() {
        const response = await request(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
          method: 'POST',
          signal: AbortSignal.timeout(1500),
        });
        return response?.interrupted === true;
      },
      async verifyMemoryStop(startedAt) {
        const root = terminalEvidence?.root;
        if (
          failure ||
          root?.id !== sessionId ||
          root.outcome !== 'interrupted' ||
          !Number.isFinite(root.idleAt) ||
          root.idleAt < startedAt ||
          projection.projection.sessions.size !== 1
        )
          return false;
        const proof = memoryReplay(sessionId);
        const endpoint = `/api/experimental/session/${encodeURIComponent(sessionId)}/log?after=0&follow=false`;
        const response = await fetch(new URL(endpoint, url), { headers, signal: AbortSignal.timeout(1500) });
        if (!response.ok) return false;
        await readSSE(
          response.body,
          proof.accept,
          () => {
            throw new Error('Неполный журнал прерывания');
          },
          true,
        );
        return proof.complete();
      },
      async finish() {
        clearInterval(replayTimer);
        // Дожидаемся текущего replay, затем дочитываем durable границы перед остановкой сервера.
        while (replayBusy && !closed) await delay(25);
        await replay();
        projection.flush();
        // Итог читаем до остановки сервера. Старый idle при resume отсекает runner по времени запуска.
        const infos = await Promise.all(
          [...projection.projection.sessions.keys()].map(async (id) => {
            const { data } = await request(`/api/session/${encodeURIComponent(id)}`);
            if (data?.id !== id) throw new Error('OpenCode API вернул итог другой сессии');
            return { id: data?.id, outcome: data?.outcome, idleAt: idleTime(data?.time?.idle) };
          }),
        );
        terminalEvidence = {
          root: infos.find((info) => info.id === sessionId) ?? null,
          childrenIdle: infos.every(
            (info) =>
              info.id === sessionId ||
              (['succeeded', 'failed', 'interrupted'].includes(info.outcome) && Number.isFinite(info.idleAt)),
          ),
        };
      },
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
