/**
 * stand.mjs
 *
 * Живая проверка стенда до запуска агента и защита от ложных блокировок.
 *
 * Причина модуля: агент (особенно быстрая «ленивая» модель) вместо вызова стендового инструмента
 * писал в задачу «стенд недоступен» и завершался, хотя мост отправителя был жив. Инструкции это
 * разрешали: в промпте осталась строка про недоступный socket/CAS master. Теперь факты окружения
 * собирает сам воркер (детерминированно, до старта агента), а заявление о недоступности без
 * выполненного инструмента — не итог попытки, а ошибка, которую попытка обязана исправить.
 *
 * Модуль не поднимает стенд и не правит его: только проверки состояния через MCP (`stand_runtime`,
 * `stand_jobs`) тем же путём, что и агент, — `scripts/mcp-call.mjs tfc-pack …`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { run } from './process.mjs';

/** Инструменты, по вызову которых видно, что агент работал со стендом, а не угадывал. */
export const STAND_TOOL_MARKERS = [
  'stand_runtime',
  'stand_jobs',
  'stand_submit',
  'stand_wait',
  'stand_log',
  'stand-queue',
  'addon-stand',
  'addon_stand',
  'pack_client',
  'schematic_print_check',
];

/** Заявление «стенд недоступен». Проверяется только вместе с фактами самопроверки. */
const STAND_CLAIM_PATTERNS = [
  /мост[а-яё]*[^.!?\n]{0,40}?(?:недоступ|не\s+доступ|не\s+отвеча|отказал|отвалил)/i,
  /sender[-\s]?доступ[а-яё]*[^.!?\n]{0,40}?(?:нет|не\s+выдан|недоступ)/i,
  /стенд[а-яё]*[^.!?\n]{0,40}?(?:недоступ|не\s+доступ|не\s+отвеча|отказал|отвалил)/i,
  /(?:недоступ|нет\s+доступа)[^.!?\n]{0,40}?стенд/i,
];

/**
 * Есть ли в тексте заявление о недоступности стенда. Текст — последний ответ агента; утверждение
 * проверяется отдельно от того, вызывал ли он инструмент (см. standToolTouched).
 * Условные строки («если стенд недоступен …») — инструкция, а не заявление, и не считаются.
 */
export function claimsStandUnavailable(text) {
  const value = String(text ?? '');
  if (!value.trim()) return false;
  return value
    .split(/\n+/)
    .filter((line) => !/^\s*(?:[-–—*>]\s*)?если/i.test(line))
    .some((line) => STAND_CLAIM_PATTERNS.some((pattern) => pattern.test(line)));
}

/** Вызывал ли агент стендовый инструмент: имя инструмента или команда оболочки с ним. */
export function standToolTouched(...values) {
  const text = values.filter(Boolean).join(' ');
  if (!text) return false;
  return STAND_TOOL_MARKERS.some((marker) => text.includes(marker));
}

/** Команда проверки для промпта и журнала: тот же путь, что у агента. */
export function standProbeArgs(workflowRepo, tool) {
  return [path.join(workflowRepo, 'scripts/mcp-call.mjs'), 'tfc-pack', tool, '{}', '--timeout', '60'];
}

// Формат scripts/stand-queue-remote.mjs. Код выхода 0 означает получение статуса,
// в том числе отрицательного. Не ищем подтверждение в произвольных заметках очереди.
function runtimeEvidence([line = '', hash = '', sdk = '']) {
  const bridge = /^Стенд через мост отправителя: worker ([A-Za-z0-9._+-]+): готов\.$/.exec(line);
  if (bridge) {
    const sha = /^SHA256 выпуска: ([a-f0-9]{64})\.$/.exec(hash)?.[1];
    if (!sha || sdk !== 'Пакет SDK отправителя: ' + bridge[1] + ' (' + sha.slice(0, 8) + ').') return null;
    return line + ' ' + sha;
  }
  const standalone = /^Самостоятельный стенд ([A-Za-z0-9._+-]+): готов\.$/.exec(line);
  const digest = /^SHA256 выпуска: ([a-f0-9]{64})\.$/.exec(hash)?.[1];
  const standalonePid = /^Исполнитель TFC: ([1-9]\d*)\.$/.exec(sdk)?.[1];
  if (standalone && digest && standalonePid) return 'standalone ' + standalone[1] + ' ' + digest + ' ' + standalonePid;
  const checkout =
    /^Runtime очереди: актуален — HEAD ([a-f0-9]{8}), origin\/main \1, ветка main, впереди 0, позади 0, изменения нет$/.exec(
      line,
    );
  const loaded = /^Исполнитель ([1-9]\d*) загрузил ([a-f0-9]{8})\.$/.exec(hash);
  if (checkout && loaded && loaded[2] === checkout[1]) return 'checkout ' + checkout[1] + ' ' + loaded[1];
  return null;
}

function queueEvidence(lines) {
  if (!/^(?:стенд свободен$|стенд занят заданием |идёт задание |идёт фоновая проверка печати схем )/.test(lines[0]))
    return null;
  const line = lines[1] ?? '';
  if (line.startsWith('Стенд через мост отправителя: ')) return runtimeEvidence(lines.slice(1));
  const prefix = 'Runtime очереди: актуален — ';
  if (!line.startsWith(prefix)) return null;
  try {
    const status = JSON.parse(line.slice(prefix.length));
    if (status?.ok !== true || status.bridge || !Number.isSafeInteger(status.worker?.pid) || status.worker.pid <= 0)
      return null;
    if (status.standalone === true) {
      const identity = status.identity;
      if (
        typeof identity?.version !== 'string' ||
        typeof identity.sha256 !== 'string' ||
        !/^([a-f0-9]{64})$/.test(identity.sha256)
      )
        return null;
      return 'standalone ' + identity.version + ' ' + identity.sha256 + ' ' + status.worker.pid;
    }
    if (
      typeof status.head === 'string' &&
      /^[a-f0-9]{40}$/.test(status.head) &&
      status.head === status.upstream &&
      status.worker.head === status.head &&
      status.branch === 'main' &&
      status.dirty === false &&
      !status.indexLock &&
      status.ahead === 0 &&
      status.behind === 0
    )
      return 'checkout ' + status.head.slice(0, 8) + ' ' + status.worker.pid;
  } catch {
    // Неизвестный формат очереди не доказывает готовность.
  }
  return null;
}

/**
 * Самопроверка стенда: `stand_runtime` и `stand_jobs` через мост отправителя.
 *
 * Возвращает { skipped } без TFC_STAND_TARGET (стенд этому воркеру не настроен) либо
 * { ok, text, checkedAt, failures }. Один повтор при сбое вызова или пустом выводе. Разовый таймаут моста не
 * должен выглядеть как «стенда нет». Факты дальше идут в промпт как есть, без пересказа.
 */
export async function standPreflight({ workflowRepo, env, timeout = 30000 } = {}) {
  if (!env?.TFC_STAND_TARGET) return { skipped: true, reason: 'TFC_STAND_TARGET не задан' };
  const script = path.join(workflowRepo ?? '', 'scripts', 'mcp-call.mjs');
  if (!fs.existsSync(script)) return { skipped: true, reason: `нет ${script}` };
  const parts = [];
  const failures = [];
  let runtime = null;
  for (const tool of ['stand_runtime', 'stand_jobs']) {
    const args = standProbeArgs(workflowRepo, tool);
    let last = null;
    for (let tryNumber = 1; tryNumber <= 2; tryNumber++) {
      try {
        const result = await run(process.execPath, args, { env, timeout, allowFailure: true });
        const text = result.stdout.trim();
        const received = !result.timedOut && result.code === 0 && Boolean(text);
        const lines = text.split(/\r?\n/);
        const evidence = tool === 'stand_runtime' ? runtimeEvidence(lines) : queueEvidence(lines);
        if (tool === 'stand_runtime') runtime = received ? evidence : null;
        const ok = received && Boolean(evidence) && (!runtime || runtime === evidence);
        last = { ok, text: text || result.stderr.trim() || (result.timedOut ? 'таймаут' : 'пустой ответ') };
        if (received) break;
      } catch (e) {
        last = { ok: false, text: e.message };
      }
    }
    if (!last.ok) failures.push(tool);
    parts.push(`${tool}:\n${last.text || 'пустой ответ'}`);
  }
  return { ok: failures.length === 0, failures, text: parts.join('\n\n'), checkedAt: Date.now() };
}

/** Как часто показывать факты в промпте: модель должна видеть, что проверка не выдумана. */
export function standFactsText(preflight, now = new Date()) {
  if (!preflight || preflight.skipped) return '';
  const time = now.toISOString().slice(0, 16).replace('T', ' ');
  return `Самопроверка стенда выполнена воркером до запуска агента (${time}, ${
    preflight.ok ? 'мост отвечает' : `отказ: ${(preflight.failures ?? []).join(', ')}`
  }):
${preflight.text}

Правила работы со стендом по этим фактам:
${preflight.ok ? '- Самопроверка прошла — «стенд недоступен» не является фактом. Проверено только чтение статуса и очереди. Приёмка требует результата задания.' : '- Самопроверка не подтвердила готовность. Укажи инструмент и причину отказа. Не меняй настройки и права.'}
- При таймауте или потере ответа не повторяй stand_submit, addon_stand и другие операции записи другим маршрутом или тем же вызовом.
- Если известен ID, используй stand_wait для этого задания. Если ID неизвестен, проверь stand_jobs без cancel в соответствующей очереди. При неоднозначности остановись и передай на ручную сверку.
- Повторить один раз можно только чтение stand_runtime без update или stand_jobs без cancel.`;
}
