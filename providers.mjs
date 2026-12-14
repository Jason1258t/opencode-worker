/**
 * Интерфейс провайдера моделей для worker — контракт, реестр и адаптер NVIDIA (задача #670).
 *
 * Контракт провайдера — объект с методами:
 *   id             — строка провайдера ('nvidia' | ...).
 *   subproviders() — [{ id, label }], у NVIDIA пустой массив.
 *   catalog()      — Promise<[{ key, model, label, contextLimit }]>, ключ каталога.
 *   readiness()    — Promise<{ ready: boolean, reason: string }>, различает готовность и unknown.
 *   check(model)   — Promise<{ ok, latencyMs, error }> — контрольный запрос одной модели.
 *   opencodeConfig(model) — блок для opencode.json (как ensureOpencodeModel в model.mjs).
 *   quota()        — Promise<{ limit, used, remaining, resetAt } | null>.
 *   limits(model)  — Promise<{ rpm, tpm, contextLimit } | null>.
 *
 * Реестр провайдеров: register(provider), listProviders(), getProvider(id).
 * Адаптер NVIDIA — nvidiaProviderAdapter из model.mjs (все вызовы integrate.api.nvidia.com — там).
 *
 * Ключ модели: provider::subprovider::model, у NVIDIA — nvidia::<модель>.
 * modelKey(provider, subprovider, model) и парсинг. Старые записи provider:model
 * читаются (обратная совместимость в model_stats).
 *
 * Хук телеметрии: onTelemetry(event) — подписчик; вызывать на каждом физическом
 * обращении к модели (контрольный запрос, начало/конец, токены, ошибка, Retry-After).
 * Пока подписчиков нет — хук только объявляется/вызывается, ничего не хранит.
 *
 * Модуль без зависимостей — worker ставится копированием папки.
 */

/** Событие телеметрии на физическое обращение к модели (doc:118, уточнение #692). */
/** @typedef {object} TelemetryEvent
 * @property {string} id
 * @property {string} at
 * @property {'step' | 'probe'} kind
 * @property {string} key
 * @property {string} executor
 * @property {string | null} devId
 * @property {number} attempt
 * @property {string | null} session
 * @property {string} role
 * @property {{ input: number, output: number, reasoning: number, cacheRead: number, cacheWrite: number }} tokens
 * @property {number} durationMs
 * @property {number} ttftMs
 * @property {{ class: string, status: number | null } | null} error
 * @property {number | null} retryAfterMs
 */

/** Реестр провайдеров: один экземпляр на процесс. */
const providers = new Map();

/** Зарегистрировать провайдера в реестре. Повторная регистрация того же id заменяет запись. */
export function register(provider) {
  if (!provider || typeof provider.id !== 'string') throw new Error('providers.register: нужен объект с id');
  providers.set(provider.id, provider);
  return provider;
}

/** Список всех зарегистрированных провайдеров. */
export function listProviders() {
  return [...providers.values()];
}

/** Получить провайдера по id (или null, если не зарегистрирован). */
export function getProvider(id) {
  return providers.get(id ?? null) ?? null;
}

/** Подписчики хука телеметрии. Вызываются на каждом физическом обращении к модели. */
const telemetrySubscribers = new Set();

/** Подписать функцию на события телеметрии. Возвращает функцию отписки. */
export function onTelemetry(subscriber) {
  if (typeof subscriber !== 'function') throw new Error('providers.onTelemetry: нужен подписчик-функция');
  telemetrySubscribers.add(subscriber);
  return () => telemetrySubscribers.delete(subscriber);
}

/** Послать событие телеметрии всем подписчикам. Без подписчиков — только объявление/вызов, nothing stored. */
export function emitTelemetry(event) {
  for (const subscriber of telemetrySubscribers) {
    try {
      subscriber(event);
    } catch {
      // Подписчик не должен ломать вызов провайдера.
    }
  }
}

/** Базовый класс контракта провайдера: методы-статьи, которые реализует каждый адаптер. */
export class ProviderContract {
  /** Строка провайдера. */
  get id() {
    throw new Error('ProviderContract.id: переопределить в адаптере');
  }
  /** Подпровайдеры: [{ id, label }], у NVIDIA — пустой массив. */
  subproviders() {
    return [];
  }
  /** Каталог: Promise<[{ key, model, label, contextLimit }]>. */
  async catalog() {
    throw new Error('ProviderContract.catalog: переопределить в адаптере');
  }
  /** Готовность: Promise<{ ready: boolean, reason: string }>. */
  async readiness() {
    throw new Error('ProviderContract.readiness: переопределить в адаптере');
  }
  /** Контрольный запрос одной модели: Promise<{ ok, latencyMs, error }>. */
  async check(_model) {
    throw new Error('ProviderContract.check: переопределить в адаптере');
  }
  /** Блок для opencode.json (как ensureOpencodeModel в model.mjs). */
  opencodeConfig(_model) {
    throw new Error('ProviderContract.opencodeConfig: переопределить в адаптере');
  }
  /** Квота: Promise<{ limit, used, remaining, resetAt } | null>. */
  async quota() {
    return null;
  }
  /** Лимиты модели: Promise<{ rpm, tpm, contextLimit } | null>. */
  async limits(_model) {
    return null;
  }
}

/** Ключ модели: provider::subprovider::model (у NVIDIA подпровайдер пуст → nvidia::<модель>). */
export function modelKey(provider, subprovider, model) {
  const p = String(provider ?? '').trim();
  const s = String(subprovider ?? '').trim();
  const m = String(model ?? '').trim();
  if (!p || !m) throw new Error('providers.modelKey: provider и модель обязательны');
  return `${p}::${s}::${m}`;
}

/** Разобрать ключ модели обратно в { provider, subprovider, model }.
 * Поддерживает новый формат provider::subprovider::model и старый provider:model
 * (обратная совместимость model_stats). */
export function parseModelKey(key) {
  const value = String(key ?? '');
  if (value.includes('::')) {
    const [provider, subprovider, model] = value.split('::');
    return { provider, subprovider: subprovider ?? '', model: model ?? '' };
  }
  const colon = value.indexOf(':');
  if (colon > 0) {
    return { provider: value.slice(0, colon), subprovider: '', model: value.slice(colon + 1) };
  }
  return { provider: value, subprovider: '', model: '' };
}

/** NVIDIA регистрируется явно в конструкторе Worker (см. worker.mjs), чтобы избежать циклической импорта model ↔ providers. */
