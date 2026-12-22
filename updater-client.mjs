/** Узкий протокол привилегированного обновляющего сервиса; команды и пути не передаются. */
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export const updaterSocket = '/run/ocw-updater/updater.sock';
export const updateJobPattern = /^[0-9a-f]{32}$/;

export function validateUpdateRequest(data) {
  const bad = (message) => {
    throw Object.assign(new Error(message), { statusCode: 400 });
  };
  if (!data || typeof data !== 'object' || Array.isArray(data)) bad('Нужен JSON-объект обновления');
  if (Object.keys(data).some((key) => !['kind', 'revision', 'timeout'].includes(key)))
    bad('Разрешены только kind, revision и timeout');
  const kind = data.kind ?? 'worker';
  if (kind !== 'worker') bad('Сейчас поддерживается только kind=worker; обновление OpenCode ещё не включено');
  if (typeof data.revision !== 'string' || !/^[0-9a-f]{40}$/i.test(data.revision))
    bad('revision должен быть полным 40-значным SHA коммита (0-9a-f)');
  const timeout = data.timeout ?? 60;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600)
    bad('timeout должен быть целым числом от 1 до 600 секунд');
  return { kind, revision: data.revision.toLowerCase(), timeout };
}

export function updaterRequest(pathname, { socketPath = updaterSocket, method = 'GET', body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: pathname,
        method,
        agent: false,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json' },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
          if (text.length > 100000) request.destroy(new Error('Слишком большой ответ обновляющего сервиса'));
        });
        response.on('error', reject);
        response.on('end', () => {
          try {
            const result = JSON.parse(text);
            if (response.statusCode < 200 || response.statusCode >= 300)
              throw Object.assign(new Error(result.error ?? `HTTP ${response.statusCode}`), {
                statusCode: response.statusCode,
              });
            resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.setTimeout(10000, () => request.destroy(new Error('Обновляющий сервис не ответил за 10 секунд')));
    request.on('error', (error) => {
      if (!['GET', 'HEAD'].includes(method.toUpperCase())) error.delivery = 'unknown';
      if (['ENOENT', 'EACCES', 'ECONNREFUSED'].includes(error.code)) {
        error.statusCode = 503;
        error.message =
          'Служба обновления недоступна: владелец должен установить updater-install.sh и проверить ocw-updater.service';
      }
      reject(error);
    });
    request.end(body ? JSON.stringify(body) : undefined);
  });
}

/** После принятия повторяем только чтение: рестарт API не создаёт ещё одно обновление. */
export async function waitUpdateJob(job, read, { timeoutMs = 3600000, intervalMs = 1000 } = {}) {
  if (!updateJobPattern.test(job?.jobId ?? '')) throw new Error('Обновляющий сервис не вернул jobId');
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const current = await read(job.jobId);
      if (['succeeded', 'failed', 'interrupted'].includes(current.status)) return current;
      lastError = null;
    } catch (error) {
      if (error.statusCode && error.statusCode < 500) throw error;
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(
    `Не дождались обновления ${job.jobId}; проверьте его статус${lastError ? `: ${lastError.message}` : ''}`,
  );
}
