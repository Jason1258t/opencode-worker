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
 * Модуль не поднимает стенд и не правит его: только read-only проверки через MCP (`stand_runtime`,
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

/**
 * Read-only самопроверка стенда: `stand_runtime` и `stand_jobs` через мост отправителя.
 *
 * Возвращает { skipped } без TFC_STAND_TARGET (стенд этому воркеру не настроен) либо
 * { ok, text, checkedAt, failures }. Один повтор на инструмент: разовый таймаут моста не
 * должен выглядеть как «стенда нет». Факты дальше идут в промпт как есть, без пересказа.
 */
export async function standPreflight({ workflowRepo, env, timeout = 30000 } = {}) {
  if (!env?.TFC_STAND_TARGET) return { skipped: true, reason: 'TFC_STAND_TARGET не задан' };
  const script = path.join(workflowRepo ?? '', 'scripts', 'mcp-call.mjs');
  if (!fs.existsSync(script)) return { skipped: true, reason: `нет ${script}` };
  const parts = [];
  const failures = [];
  for (const tool of ['stand_runtime', 'stand_jobs']) {
    const args = standProbeArgs(workflowRepo, tool);
    let last = null;
    for (let tryNumber = 1; tryNumber <= 2; tryNumber++) {
      try {
        const result = await run(process.execPath, args, { env, timeout, allowFailure: true });
        last = { ok: !result.timedOut && result.code === 0, text: (result.stdout || result.stderr || '').trim() };
      } catch (e) {
        last = { ok: false, text: e.message };
      }
      if (last.ok) break;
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
- Самопроверка прошла — «стенд недоступен» не является фактом. Живая приёмка выполняется инструментами
  (stand_submit → stand_wait, addon_stand, pack_client) через мост; «не проверял» и «недоступно» без
  выполненного вызова — незавершённая работа, а не блокировка.
- Инструмент отказал — это отказ инструмента, а не отсутствие стенда: сохрани точную строку отказа,
  повтори один раз другим маршрутом (shell MCP ↔ npm run stand-queue) и только потом фиксируй блокировку
  с этой строкой и обеими командами.
- Самопроверка отказала — приведи её строку целиком, не заменяй её выводом по памяти.`;
}
