/**
 * Доступность моделей политики: сопоставление тирлиста с каталогами провайдеров и
 * контрольными запросами. Модуль без зависимостей — воркер ставится копированием папки.
 *
 * Доступность — это не тир и не «выбрана ли модель подбором»: запись отвечает, есть ли
 * модель в каталоге провайдера и отвечает ли она на контрольный запрос. Результат
 * кэшируется по времени (ttlMs) и публикуется в снимке воркера отдельно от тирлиста.
 */
import { modelTiers } from './model-tiers.mjs';

/** Статусы записи доступности. */
export const AVAILABILITY_STATUS = {
  /** Есть в каталоге провайдера и контрольный запрос пройден. */
  available: 'available',
  /** Есть в каталоге, но контрольный запрос не прошёл. */
  unavailable: 'unavailable',
  /** Есть в каталоге, проверка не выполнялась или устарела. */
  unverified: 'unverified',
  /** Каталог знает модель, но слот выключен или нет ключа — проверить нельзя. */
  disabled: 'disabled',
  /** Модели нет ни в одном известном каталоге провайдера. */
  unsupported: 'unsupported',
};

/** Человекочитаемая подпись статуса. */
export const AVAILABILITY_LABEL = {
  available: 'доступна',
  unavailable: 'недоступна',
  unverified: 'не проверена',
  disabled: 'провайдер выключен',
  unsupported: 'нет в каталоге',
};

/** Плоский список моделей политики из тирлиста: id и тир. */
export function policyModels(tiers = modelTiers) {
  return Object.entries(tiers).flatMap(([tier, ids]) => ids.map((id) => ({ id, tier })));
}

/** Владелец каталога из идентификатора модели: nvidia/x/y → nvidia. */
export function ownerOf(id) {
  return String(id ?? '').split('/')[0] || '';
}

/**
 * Где модель числится: каталоги, которые её содержат, и первый провайдер, которым её
 * можно проверить (включён, есть ключ, каталог известен).
 * providers: [{ name, enabled, key, ready, catalog: string[] | null }]
 * catalog: null — каталог ещё не читался или недоступен, наличие модели неизвестно.
 */
export function locateModel(id, providers = []) {
  const offered = [];
  let checkable = null;
  for (const prov of providers) {
    if (!Array.isArray(prov.catalog)) continue;
    if (!prov.catalog.includes(id)) continue;
    offered.push(prov.name);
    if (checkable === null && prov.enabled && prov.key && prov.ready !== false) checkable = prov.name;
  }
  return { offered, checkable };
}

/** Есть ли хотя бы один включённый провайдер, каталог которого недоступен. */
function catalogUnknown(providers = []) {
  return providers.some((prov) => prov.enabled && prov.key && !Array.isArray(prov.catalog));
}

/**
 * Пересобрать записи доступности: наличие в каталогах — свежее, результаты контрольных
 * запросов — из прошлых записей, если они моложе ttlMs и провайдер не сменился.
 * Возвращает { records, toProbe }.
 */
export function planAvailability({
  models = policyModels(),
  providers = [],
  previous = [],
  now = Date.now(),
  ttlMs = 0,
} = {}) {
  const prev = new Map((previous ?? []).map((r) => [r?.id, r]));
  const unknown = catalogUnknown(providers);
  const records = [];
  const toProbe = [];
  for (const { id, tier } of models) {
    const { offered, checkable } = locateModel(id, providers);
    const old = prev.get(id);
    const fresh =
      old &&
      typeof old.checkedAt === 'number' &&
      ttlMs > 0 &&
      now - old.checkedAt < ttlMs &&
      old.provider === checkable;
    let status;
    let reason;
    if (unknown) {
      // Каталог включённого провайдера недоступен — про модель ничего сказать нельзя.
      status = AVAILABILITY_STATUS.unverified;
      reason = 'каталог провайдера недоступен';
    } else if (!offered.length) {
      status = AVAILABILITY_STATUS.unsupported;
      reason = 'нет ни в одном каталоге провайдера';
    } else if (checkable === null) {
      status = AVAILABILITY_STATUS.disabled;
      reason = `предлагается ${offered.join(', ')}, но слот выключен или нет ключа`;
    } else if (fresh) {
      status = old.status;
      reason = old.reason;
    } else {
      status = AVAILABILITY_STATUS.unverified;
      reason = 'проверка не выполнялась';
    }
    const record = {
      id,
      tier,
      owner: ownerOf(id),
      offered,
      provider: checkable,
      status,
      reason,
      detail: fresh ? (old.detail ?? null) : null,
      durationMs: fresh ? (old.durationMs ?? null) : null,
      checkedAt: fresh ? old.checkedAt : null,
    };
    records.push(record);
    if (!unknown && checkable && !fresh) toProbe.push(record);
  }
  return { records, toProbe };
}

/** Записать результат контрольного запроса в запись доступности. */
export function applyProbe(record, { ok, detail, durationMs }, at = Date.now()) {
  return {
    ...record,
    status: ok ? AVAILABILITY_STATUS.available : AVAILABILITY_STATUS.unavailable,
    reason: ok ? 'контрольный запрос пройден' : detail || 'контрольный запрос не прошёл',
    detail: detail ?? null,
    durationMs: typeof durationMs === 'number' ? durationMs : null,
    checkedAt: at,
  };
}

/** Разово ограничить время ожидания промиса абсолютным дедлайном. */
function raceDeadline(promise, remainingMs, label) {
  if (!Number.isFinite(remainingMs)) return promise;
  if (remainingMs <= 0) return Promise.resolve({ ok: false, detail: `дедлайн истёк до пробы ${label}` });
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, detail: `дедлайн: ${label} не уложился` }), remainingMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Контрольные запросы по плану с ограничением параллельности и общим дедлайном.
 * check(record) возвращает Promise<{ ok, detail, durationMs }>.
 */
export async function probeAvailability({ toProbe = [], check, deadlineAt, concurrency = 2, onProgress } = {}) {
  const done = [];
  const active = new Set();
  let next = 0;
  const launch = () => {
    while (next < toProbe.length && active.size < concurrency) {
      const record = toProbe[next++];
      const run = (async () => {
        const started = Date.now();
        let result;
        try {
          const remaining = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
          result = await raceDeadline(check(record), remaining, record.id);
        } catch (e) {
          result = { ok: false, detail: e?.message || 'проверка прервана' };
        }
        const applied = applyProbe(record, { ...result, durationMs: result?.durationMs ?? Date.now() - started });
        done.push(applied);
        onProgress?.(applied);
        return applied;
      })().finally(() => active.delete(run));
      active.add(run);
    }
  };
  launch();
  while (active.size > 0) {
    await Promise.race(active);
    launch();
  }
  return done;
}

/**
 * Свести каталоги провайдеров в компактную сводку: кто и что предлагает.
 * owners — плоский объект «владелец: сколько моделей», а не массив объектов: сервер сборки
 * обрезает снимок по глубине (5 уровней), и вложенный массив объектов терялся бы в хранении.
 */
export function catalogSummary(providers = []) {
  return providers
    .filter((prov) => Array.isArray(prov.catalog) && prov.catalog.length)
    .map((prov) => {
      const owners = new Map();
      for (const id of prov.catalog) {
        const owner = ownerOf(id);
        owners.set(owner, (owners.get(owner) ?? 0) + 1);
      }
      const sorted = [...owners.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      return {
        provider: prov.name,
        enabled: Boolean(prov.enabled),
        key: Boolean(prov.key),
        count: prov.catalog.length,
        owners: Object.fromEntries(sorted),
      };
    });
}
