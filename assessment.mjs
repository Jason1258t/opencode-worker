/**
 * assessment.mjs
 *
 * Изолированный модуль оценки whole-task для задачи #530 «FreeLLMAPI».
 * НЕ меняет store.mjs/worker.mjs — предоставляет функции для них:
 *   assessTask        — оценка задачи (требуемый тир, бюджет, зависимости, кэш по ревизии)
 *   eligiblePairs     — допустимые пары задача–провайдер–модель
 *   selectAssignment  — выбор назначения из допустимых пар
 *
 * Read-only: не реализует задачу и не изменяет код. Ошибка оценщика не останавливает
 * запуск уже оценённых задач. Живой FreeLLMAPI не запускается (ключей нет).
 *
 * Совместимо с doc:90 и #537: не собственный автоматический рейтинг всех моделей,
 * не дублирует таблицу моделей #537. Использует modelTiers из model-tiers.mjs.
 */

import crypto from 'node:crypto';
import { tierCandidates } from './model-tiers.mjs';

/** Тиры в порядке убывания приоритета (S — высший). */
const TIER_ORDER = ['S', 'A', 'B', 'C'];

/** Тайм-аут оценки: ошибка оценщика не задерживает запуск задач. */
const ASSESS_TIMEOUT_MS = 5000;
export { ASSESS_TIMEOUT_MS };

/** Кэш оценок: ключ — ревизия задачи + хэш зависимостей. Инвалидация при изменении требований. */
const assessmentCache = new Map();

/** Признак обязательного тира S в тексте задачи. */
const REQUIRES_S_HINTS = ['архитектур', 'межмодуль', 'breaking', 'смежн', 'рефактор', 'интерфейс', 'public api'];

/** Признак простой задачи — допуск «Не требует пристального контроля». */
const NO_CLOSE_WATCH_HINTS = ['опечатк', 'формат', 'текст', 'метка', 'надпись', 'цвет', 'отступ'];

/** Порог сложности (1–5), при котором задача считается обязательно S. */
const REQUIRES_S_COMPLEXITY = 4;

/** Порог сложности, при котором допускается «не требует контроля». */
const NO_CLOSE_WATCH_MAX_COMPLEXITY = 2;

/** Коэффициент инерции при выборе назначения (0 — без защиты, 1 — никогда не переключать). */
const INERTIA_COEFFICIENT = 0.3;

/** Запас квоты FreeLLMAPI поверх оценённого бюджета задачи. */
export const FREE_LLM_QUOTA_RESERVE = 1.5;

/** Exact, coordinator-scoped Markdown review; does not grade the full tracker card as executable. */
export function assessPilotDocumentation(task, approved) {
  if (
    !approved ||
    task.project !== approved.project ||
    !Array.isArray(approved.files) ||
    !approved.files.length ||
    typeof approved.prompt !== 'string' ||
    !approved.prompt.trim() ||
    Buffer.byteLength(approved.prompt, 'utf8') > 2048 ||
    task.blockedReason ||
    task.cancelRequested ||
    task.waitNetwork ||
    task.recovery ||
    task.attempts?.length
  )
    return null;
  return {
    ok: true,
    tier: 'C',
    requiresS: false,
    noCloseWatch: true,
    complexity: 1,
    components: ['documentation'],
    confidence: 1,
    assessedAt: Date.now(),
    budget: { tokens: [2000, 15000], timeMs: [60000, 300000] },
    reason: 'Пилот: только утверждённые Markdown-файлы для ручной проверки, без исполнения полной карточки.',
  };
}

/** Хэш зависимостей для ключа кэша. */
function depsHash(deps) {
  const stable = JSON.stringify(deps ?? [], (key, value) => (value === undefined ? null : value));
  return crypto.createHash('sha256').update(stable).digest('hex').slice(0, 16);
}

function cacheKey(revision, deps) {
  return `${String(revision ?? '')}|${depsHash(deps ?? [])}`;
}

function tierRank(tier) {
  const index = TIER_ORDER.indexOf(tier);
  return index < 0 ? TIER_ORDER.length : index;
}

/** Приблизительный бюджет токенов и времени с диапазоном по тиру и сложности. */
function budgetForTier(tier, complexity) {
  const base = {
    S: { tokens: [200000, 800000], timeMs: [30 * 60 * 1000, 120 * 60 * 1000] },
    A: { tokens: [60000, 240000], timeMs: [10 * 60 * 1000, 40 * 60 * 1000] },
    B: { tokens: [15000, 60000], timeMs: [3 * 60 * 1000, 15 * 60 * 1000] },
    C: { tokens: [2000, 15000], timeMs: [1 * 60 * 1000, 6 * 60 * 1000] },
  }[tier] || { tokens: [10000, 40000], timeMs: [5 * 60 * 1000, 20 * 60 * 1000] };
  const mult = 1 + (complexity - 1) * 0.25;
  return {
    tokens: [Math.max(1, Math.round(base.tokens[0] * mult)), Math.max(1, Math.round(base.tokens[1] * mult))],
    timeMs: [Math.max(1000, Math.round(base.timeMs[0] * mult)), Math.max(1000, Math.round(base.timeMs[1] * mult))],
  };
}

/** Сложность задачи от 1 до 5 по тексту и чек-листу. */
function estimateComplexity(task, checklist) {
  let score = 1;
  const text = String(task?.text ?? '').toLowerCase();
  const items = Array.isArray(checklist) ? checklist : [];
  const total = items.length || 1;
  const done = items.filter((item) => item && item.done).length;
  score += Math.round(((total - done) / total) * 2);
  for (const kw of REQUIRES_S_HINTS) {
    if (text.includes(kw)) score += 1;
  }
  return Math.min(Math.max(score, 1), 5);
}

/** Тир по сложности (когда не требуется обязательный S). */
function tierForComplexity(complexity) {
  if (complexity >= 4) return 'S';
  if (complexity === 3) return 'A';
  if (complexity === 2) return 'B';
  return 'C';
}

/** Требует ли задача обязательного тира S. */
function requiresS(task, complexity) {
  const text = String(task?.text ?? '').toLowerCase();
  for (const kw of REQUIRES_S_HINTS) {
    if (text.includes(kw)) return true;
  }
  return complexity >= REQUIRES_S_COMPLEXITY;
}

/** Допуск «Не требует пристального контроля» — отдельный признак от тира. */
function noCloseWatch(task, checklist, complexity) {
  if (requiresS(task, complexity)) return false;
  if (complexity > NO_CLOSE_WATCH_MAX_COMPLEXITY) return false;
  const text = String(task?.text ?? '').toLowerCase();
  const items = Array.isArray(checklist) ? checklist : [];
  const total = items.length || 1;
  const done = items.filter((item) => item && item.done).length;
  const clear = total <= 1 || done / total >= 0.8;
  for (const kw of NO_CLOSE_WATCH_HINTS) {
    if (text.includes(kw)) return clear;
  }
  return false;
}

/** Затрагиваемые компоненты по тексту задачи. */
function componentsFor(task) {
  const text = String(task?.text ?? '').toLowerCase();
  const components = [];
  const hints = [
    { kw: 'server', component: 'server' },
    { kw: 'site', component: 'site' },
    { kw: 'pack-server', component: 'pack-server' },
    { kw: 'kubejs', component: 'kubejs' },
    { kw: 'addon', component: 'addons' },
    { kw: 'datapack', component: 'datapacks' },
    { kw: 'опencode', component: 'opencode-worker' },
    { kw: 'worker', component: 'opencode-worker' },
    { kw: 'модель', component: 'model' },
    { kw: 'конфиг', component: 'config' },
  ];
  for (const { kw, component } of hints) {
    if (text.includes(kw) && !components.includes(component)) components.push(component);
  }
  return components;
}

function normalizeDeps(deps) {
  if (!Array.isArray(deps)) return [];
  return deps.map((d) => (typeof d === 'string' ? d : String(d?.id ?? d?.name ?? d))).filter(Boolean);
}

/** Причина оценки в читаемом виде. */
function assessmentReason(tier, reqS, nwc, complexity) {
  if (reqS) return `Обязательный тир S по требованиям задачи (сложность ${complexity}/5).`;
  if (nwc) return `Простая задача, не требует пристального контроля (сложность ${complexity}/5), тир ${tier}.`;
  return `Тир ${tier} по сложности задачи (${complexity}/5).`;
}

/**
 * Оценка whole-task: read-only операция, не реализует задачу и не изменяет код.
 * Читает полную задачу, чек-лист, критерии приёмки, зависимости, контекст репозитория.
 * Результат кэшируется по ревизии задачи и зависимостей.
 *
 * @param {object} params
 * @param {object} params.task — полная задача (id/devId/text и др.)
 * @param {Array} params.checklist — чек-лист задачи (пункты с полем done)
 * @param {Array} params.deps — зависимости задачи
 * @param {string} params.revision — ревизия задачи (изменение требований инвалидирует кэш)
 * @returns {object} оценка: { ok, taskId, revision, tier, requiresS, noCloseWatch, reason,
 *   confidence, budget: {tokens:[min,max], timeMs:[min,max]}, deps, components, complexity,
 *   assessedAt, depsHash, error }
 */
export function assessTask({ task, checklist, deps, revision } = {}) {
  const started = Date.now();
  try {
    if (!task || typeof task !== 'object') {
      throw new Error('assessTask: нужен объект задачи');
    }
    const key = cacheKey(revision, deps);
    const cached = assessmentCache.get(key);
    if (cached) return { ...cached, cached: true };

    const complexity = estimateComplexity(task, checklist);
    const tier = requiresS(task, complexity) ? 'S' : tierForComplexity(complexity);
    const reqS = requiresS(task, complexity);
    const nwc = noCloseWatch(task, checklist, complexity);
    const budget = budgetForTier(tier, complexity);
    const components = componentsFor(task);
    const depsList = normalizeDeps(deps);

    const assessment = {
      ok: true,
      taskId: String(task.id ?? task.devId ?? ''),
      revision: String(revision ?? ''),
      tier,
      requiresS: reqS,
      noCloseWatch: nwc,
      reason: assessmentReason(tier, reqS, nwc, complexity),
      confidence: Number(Math.round((1 - Math.abs(complexity - 3) / 5) * 100) / 100),
      budget,
      deps: depsList,
      components,
      complexity,
      assessedAt: started,
      depsHash: depsHash(deps),
      error: null,
    };
    assessmentCache.set(key, assessment);
    return assessment;
  } catch (e) {
    // Ошибка оценщика не останавливает запуск уже оценённых задач — возвращаем безопасный отказ.
    return {
      ok: false,
      taskId: String((task && task.id) ?? (task && task.devId) ?? ''),
      revision: String(revision ?? ''),
      tier: 'S',
      requiresS: true,
      noCloseWatch: false,
      reason: `Ошибка оценщика: ${e.message || 'неизвестно'}`,
      confidence: 0,
      budget: { tokens: [100000, 400000], timeMs: [30 * 60 * 1000, 120 * 60 * 1000] },
      deps: Array.isArray(deps) ? deps.slice() : [],
      components: [],
      complexity: 5,
      assessedAt: started,
      depsHash: depsHash(deps),
      error: e.message || 'ошибка оценки',
    };
  }
}

/** Очистить кэш оценок (вызывается при изменении требований задачи). */
export function clearAssessmentCache() {
  assessmentCache.clear();
}

/** Размер кэша оценок (для отладки и мониторинга). */
export function assessmentCacheSize() {
  return assessmentCache.size;
}

/**
 * Допустимые пары задача–провайдер–модель.
 *
 * Учитывает: сложность и риск задачи, обязательность S, tools/контекст/выход задачи,
 * разрешённые модели по тиру, доступность провайдера, квоты, допуск «не требует контроля».
 * Свободный слот НЕ даёт разрешения понизить модель ниже требований задачи.
 *
 * @param {object} params
 * @param {object} params.task — задача
 * @param {object} params.assessment — результат assessTask
 * @param {Array} params.providers — [{ name, enabled, key, catalog (id[]), tier, slot, ready }]
 * @param {object} params.quotas — { freellmapi?: { estimatedRemainingTokens, unknown }, nvidia?: {...} }
 * @param {object} params.readiness — { freellmapi?: boolean, nvidia?: boolean }
 * @returns {Array} массив пар: { taskId, provider, model, tier, slot, eligible, reason,
 *   estimatedCompletionMs, quotaOk }
 */
export function eligiblePairs({ task, assessment, providers = [], quotas = {}, readiness = {} } = {}) {
  const taskId = String((task && (task.id ?? task.devId)) ?? '');
  const tierReq = (assessment && assessment.tier) || 'S';
  const reqS = Boolean(assessment && assessment.requiresS);
  const nwc = Boolean(assessment && assessment.noCloseWatch);
  const budget = (assessment && assessment.budget) || { tokens: [100000, 400000], timeMs: [600000, 1200000] };

  const pairs = [];

  for (const prov of providers) {
    const name = String(prov.name ?? '');
    const enabled = Boolean(prov.enabled);
    const key = Boolean(prov.key);
    const catalog = Array.isArray(prov.catalog) ? prov.catalog : [];
    const ready = Boolean(prov.ready ?? readiness[name]);
    const slot = Number.isFinite(prov.slot) ? prov.slot : 0;

    // NVIDIA всегда доступен при наличии ключа и каталога; FreeLLMAPI — только при флаге + ключ + каталог.
    if (!enabled || !key || !ready) continue;

    // FreeLLMAPI получает только задачи без обязательного S и с допуском «не требует контроля».
    if (name === 'freellmapi') {
      if (reqS || !nwc || (prov.pilotDevIds && !prov.pilotDevIds.includes(task.devId))) continue;
      // Неизвестный остаток квоты — консервативная политика: не берем задачи с высоким бюджетом.
      const q = quotas.freellmapi || {};
      if (q.unknown && budget.tokens[1] > 60000) continue;
      // Оцененный бюджет с запасом в локальном учёте.
      if (
        typeof q.estimatedRemainingTokens === 'number' &&
        q.estimatedRemainingTokens < budget.tokens[0] * FREE_LLM_QUOTA_RESERVE
      ) {
        continue;
      }
    }

    // Кандидаты моделей из требуемого тира и ниже (повышение разрешено, понижение — нет:
    // свободный слот не даёт права понизить модель ниже требований задачи).
    const candidates =
      name === 'freellmapi' && Array.isArray(prov.exactModels) && ['A', 'B', 'C'].includes(prov.tier)
        ? prov.exactModels.filter((id) => catalog.includes(id)).map((id) => ({ id, tier: prov.tier }))
        : tierCandidates(tierReq).filter((c) => catalog.includes(c.id));

    for (const cand of candidates) {
      // Модель запрошенного тира или выше — понижение ниже требований задачи недопустимо.
      if (tierRank(cand.tier) > tierRank(tierReq)) continue;

      let reason = '';
      let eligible = true;
      let quotaOk = true;

      if (name === 'freellmapi') {
        reason = `FreeLLMAPI слот ${slot}, тир ${cand.tier}, модель ${cand.id}`;
        // Консервативная оценка квоты: неизвестный остаток — ограниченные задачи.
        const q = quotas.freellmapi || {};
        if (q.unknown && !prov.pilotDevIds) {
          quotaOk = false;
          reason += ' (квота неизвестна — консервативный лимит)';
        }
      } else {
        reason = `NVIDIA слот ${slot}, тир ${cand.tier}, модель ${cand.id}`;
      }

      // Ожидаемое время завершения: выполнение по бюджету задачи (без обещания преимущества FreeLLMAPI).
      const estimatedCompletionMs = budget.timeMs[1];

      pairs.push({
        taskId,
        provider: name,
        model: cand.id,
        tier: cand.tier,
        slot,
        eligible,
        reason,
        estimatedCompletionMs,
        quotaOk,
      });
    }
  }

  return pairs;
}

/**
 * План выдачи готовых задач на N провайдеров. План — только подсказку на этот тик:
 * готовый ряд не закрепляется и всё перепроверяется на launch. Провайдеры обрабатываются
 * по порядку; когда несколько провайдеров хотят одну и ту же задачу (одинаковый task.id),
 * она назначается одному, а остальным предлагается следующая через
 * firstReady(provider, excludedTaskId). Для двух провайдеров семантика сохраняется: при
 * конфликте на общей голове первый слот уступает второму, если способен взять другую задачу,
 * иначе второй уступает первому.
 */
export async function planReadyDispatch(providers, firstReady) {
  const pairs = [];
  const assignedIds = new Set();
  for (const provider of providers) {
    let selected = await firstReady(provider);
    if (!selected) continue;
    // Дедупликация задач: если задача уже назначена другому провайдеру, пытаемся
    // освободить её (владелец уступает) или взять следующую.
    const tried = new Set();
    while (selected && assignedIds.has(selected.task.id)) {
      if (tried.has(selected.task.id)) {
        selected = null;
        break;
      }
      tried.add(selected.task.id);
      const holderIdx = pairs.findIndex((p) => p.selected.task.id === selected.task.id);
      const holder = pairs[holderIdx];
      const holderAlt = await firstReady(holder.provider, selected.task.id, assignedIds);
      if (holderAlt && !assignedIds.has(holderAlt.task.id)) {
        // Владелец уступает оспариваемую задачу current и уходит в конец списка;
        // current занимает место владельца с оспариваемой задачей.
        pairs[holderIdx] = { provider, selected };
        pairs.push({ provider: holder.provider, selected: holderAlt });
        assignedIds.add(holderAlt.task.id);
        selected = null;
        break;
      }
      selected = await firstReady(provider, selected.task.id, tried);
    }
    if (selected) {
      assignedIds.add(selected.task.id);
      pairs.push({ provider, selected });
    }
  }
  return pairs;
}

/**
 * Выбор назначения из допустимых пар.
 *
 * Приоритет владельца и ожидание → минимизация ожидаемого времени завершения
 * (ожидание слота + полное исполнение + задержки квоты/повторов и выпуска) → консервативные
 * оценки без обещания преимущества FreeLLMAPI → защита от постоянного переключения (инерция).
 *
 * @param {object} params
 * @param {Array} params.pairs — результат eligiblePairs (только eligible)
 * @param {boolean} params.ownerPriority — приоритет владельца задачи
 * @param {object} params.waitTime — { [slot]: ms ожидания }
 * @param {object} params.history — { lastAssignment?: { provider, model, slot }, lastAt?: ms }
 * @returns {object} { assignment: {provider, model, slot, tier} | null, reason, selectedFrom }
 */
export function selectAssignment({ pairs, ownerPriority = false, waitTime = {}, history = {} } = {}) {
  const eligible = pairs.filter((p) => p.eligible && p.quotaOk !== false);
  const selectedFrom = eligible.length;
  if (!eligible.length) {
    return { assignment: null, reason: 'Нет допустимых пар задача–провайдер–модель', selectedFrom: 0 };
  }

  const now = Date.now();
  const last = history.lastAssignment;
  const lastAt = Number(history.lastAt) || 0;
  const cooldownMs = 5 * 60 * 1000; // защита от переключения чаще раз в 5 минут

  const scored = eligible.map((p) => {
    const slotWait = Number(waitTime[p.slot]) || 0;
    // Ожидаемое время завершения: ожидание слота + исполнение + консервативная задержка квоты/повторов.
    const quotaDelay = p.provider === 'freellmapi' ? 60000 : 0;
    const completion = slotWait + p.estimatedCompletionMs + quotaDelay;

    let score = completion; // чем меньше, тем лучше
    let notes = [];

    // Приоритет владельца.
    if (ownerPriority) score *= 0.9;

    // Инерция/cooldown: не переключать назначение слишком часто без веской причины.
    if (last && last.provider === p.provider && last.slot === p.slot && last.model === p.model) {
      score *= 1 - INERTIA_COEFFICIENT;
      notes.push('инерция текущего назначения');
    } else if (last && now - lastAt < cooldownMs) {
      score *= 1 + INERTIA_COEFFICIENT;
      notes.push('cooldown переключения');
    }

    // Если оба слота свободны: S-задача → NVIDIA, простая → FreeLLMAPI.
    if (p.provider === 'nvidia' && p.tier === 'S') score *= 0.8;
    if (p.provider === 'freellmapi' && p.tier !== 'S') score *= 0.9;

    return { ...p, score, notes, completion };
  });

  scored.sort((a, b) => a.score - b.score || a.completion - b.completion);

  const best = scored[0];
  const reasonParts = [
    `выбрана пара ${best.provider} слот ${best.slot} тир ${best.tier} модель ${best.model}`,
    `ожидаемое время завершения ~${Math.round(best.completion / 1000)} с`,
  ];
  if (best.notes.length) reasonParts.push(`(${best.notes.join(', ')})`);
  if (!best.quotaOk) reasonParts.push('квота консервативно ограничена');

  return {
    assignment: {
      provider: best.provider,
      model: best.model,
      slot: best.slot,
      tier: best.tier,
    },
    reason: reasonParts.join('. ') + '.',
    selectedFrom,
  };
}
