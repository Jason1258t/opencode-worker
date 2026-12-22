import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
const max = 8 * 1024 * 1024;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function readFile(file, limit) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > limit)
      throw Error('Нужен непустой обычный файл в пределах лимита');
    const bytes = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== stat.size) throw Error('Размер файла изменился');
    return bytes.subarray(0, total);
  } finally {
    await handle.close();
  }
}
async function bounded(response, limit) {
  const chunks = [];
  let total = 0;
  for await (const part of response.body ?? []) {
    total += part.length;
    if (total > limit) throw Error('Превышен размер ответа');
    chunks.push(part);
  }
  return Buffer.concat(chunks, total);
}

// Операторский клиент. Реквизиты не берутся из Pack, окружения демона или runner handoff.
export async function uploadTaskArtifact({ url, ref, file, tokenFile }) {
  const target = new URL(url);
  if (
    target.pathname !== '/' ||
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    !(
      target.protocol === 'https:' ||
      (target.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname))
    )
  )
    throw Error('Нужен HTTPS origin OCW');
  if (typeof ref !== 'string' || !/^tfc:[\w.-]+\/[\w.-]+:[1-9]\d*$/.test(ref)) throw Error('Нужен точный TaskRef TFC');
  const name = basename(file);
  if (!name || name !== name.trim() || name.length > 200 || /[/\\\p{Cc}]/u.test(name))
    throw Error('Неверное имя вложения');
  const token = (await readFile(tokenFile, 128)).toString('utf8').trim();
  if (!/^ocwa_[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Нужен отдельный токен переноса вложений');
  const bytes = await readFile(file, max),
    digest = sha(bytes);
  if (bytes.includes(Buffer.from(token)) || name.includes(token)) throw Error('Файл содержит ключ переноса вложений');
  const path = '/tasks/' + encodeURIComponent(ref) + '/artifacts/';
  async function request(suffix, options) {
    let response;
    try {
      response = await fetch(target.origin + path + suffix, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { 'X-OCW-Artifact': 'Bearer ' + token, ...options.headers },
      });
    } catch {
      throw Error('Передача не подтверждена. Исход записи неизвестен, повтор не выполнялся');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('OCW отказал в передаче вложения (HTTP ' + response.status + '). Запись не подтверждена');
    }
    if (response.headers.get('task-service-version') !== 'v1') {
      await response.body?.cancel();
      throw Error('Не подтверждена версия переноса вложений');
    }
    return response;
  }
  const response = await request('content', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(bytes.length),
      'X-File-Name': encodeURIComponent(name),
      'X-File-Sha256': digest,
    },
    body: bytes,
  });
  let result;
  try {
    result = JSON.parse((await bounded(response, 16384)).toString('utf8'));
  } catch {
    throw Error('Квитанция вложения не подтверждена, запись могла состояться');
  }
  if (!result || typeof result !== 'object' || Array.isArray(result))
    throw Error('Квитанция вложения не подтверждена, запись могла состояться');
  const artifact = result.artifact;
  if (
    result.id !== ref ||
    typeof result.existed !== 'boolean' ||
    artifact?.name !== name ||
    artifact.sha256 !== digest ||
    artifact.size !== bytes.length ||
    typeof artifact.file_id !== 'string' ||
    !/^[a-zA-Z0-9]{20}$/.test(artifact.file_id)
  )
    throw Error('Квитанция не совпадает с вложением, запись могла состояться');
  const stored = await request(artifact.file_id + '/content', { method: 'GET' });
  const verified = await bounded(stored, max);
  if (stored.headers.get('x-file-sha256') !== digest || verified.length !== bytes.length || sha(verified) !== digest)
    throw Error('Содержимое вложения не подтверждено');
  return {
    id: ref,
    existed: result.existed,
    artifact: { file_id: artifact.file_id, name, sha256: digest, size: bytes.length },
    verified: true,
  };
}
