/**
 * Кеш ответов бенча (подзадача 4).
 * Переиспользует неизменяемые ответы между совместимыми оценщиками без
 * повторного вызова модели, но не подменяет новый прогон при изменении
 * входа/конфига/датасета.
 *
 * Ключ кеша включает: hash(промпт/вход), ревизию модели, провайдер, шлюз,
 * harness/config, sampling, seed, версию набора данных.
 * Версия оценщика (evaluatorVersion) хранится отдельно — не входит в ключ,
 * но записывается вместе с записью кеша.
 *
 * Хранение: файловое (JSON под cacheDir/<key>/) + опционально в памяти.
 * Атомарная запись (tmp + rename). Нет внешних зависимостей — только
 * встроенные модули Node.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_CACHE_DIR = path.join(process.cwd(), 'bench', '.cache');

/** Детерминированная сериализация значения для хэширования. */
function stableStringify(value) {
  return JSON.stringify(value, (key, val) => {
    if (val === undefined) return undefined;
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const sorted = {};
      for (const k of Object.keys(val).sort()) sorted[k] = val[k];
      return sorted;
    }
    return val;
  });
}

/** Хэш sha256 произвольного значения. */
function hashValue(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

/**
 * Сформировать ключ кеша для прогона.
 * Включает все компоненты, влияющие на результат модели, кроме evaluatorVersion.
 * Возвращает строку (hex sha256).
 */
export function cacheKey({
  promptOrInput,
  modelRevision,
  provider,
  gateway,
  harness,
  config,
  sampling,
  seed,
  datasetVersion,
} = {}) {
  const components = {
    inputHash: hashValue(promptOrInput),
    modelRevision: String(modelRevision ?? ''),
    provider: String(provider ?? ''),
    gateway: String(gateway ?? ''),
    harness: stableStringify(harness ?? {}),
    config: stableStringify(config ?? {}),
    sampling: stableStringify(sampling ?? {}),
    seed: String(seed ?? ''),
    datasetVersion: String(datasetVersion ?? ''),
  };
  return hashValue(components);
}

/** Создать кеш. cacheDir — директория для файлового хранения. */
export function createCache({ cacheDir = DEFAULT_CACHE_DIR } = {}) {
  const resolvedDir = path.resolve(cacheDir);
  const memory = new Map(); // key → entry (горячие записи)

  function entryDir(key) {
    return path.join(resolvedDir, String(key));
  }

  function entryPath(key) {
    return path.join(entryDir(key), 'entry.json');
  }

  function rawPath(key) {
    return path.join(entryDir(key), 'raw.json');
  }

  /** Атомарная запись JSON-файла (tmp + rename). */
  function writeJsonAtomic(filePath, data) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.tmp_${process.pid}_${Date.now()}.json`);
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }

  /** Прочитать JSON-файл безопасно; вернёт null при отсутствии/ошибке. */
  function readJson(filePath) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  }

  /** Собрать запись кеша. */
  function makeEntry(key, value, meta, rawArtifact) {
    return {
      key,
      value,
      modelRevision: meta.modelRevision ?? '',
      provider: meta.provider ?? '',
      gateway: meta.gateway ?? '',
      harness: meta.harness ?? {},
      config: meta.config ?? {},
      sampling: meta.sampling ?? {},
      seed: meta.seed ?? '',
      datasetVersion: meta.datasetVersion ?? '',
      evaluatorVersion: meta.evaluatorVersion ?? '',
      createdAt: meta.createdAt ?? new Date().toISOString(),
      rawArtifact,
    };
  }

  /** Получить запись по ключа (null, если нет). */
  function get(key) {
    const k = String(key);
    if (memory.has(k)) return { ...memory.get(k) };

    const entry = readJson(entryPath(k));
    if (!entry) return null;

    // Поддержка старых записей без поля rawArtifact — дочитать из raw.json.
    if (entry.rawArtifact === undefined) {
      const raw = readJson(rawPath(k));
      if (raw !== undefined) entry.rawArtifact = raw;
    }

    memory.set(k, entry);
    return { ...entry };
  }

  /** Проверить наличие записи по ключу. */
  function has(key) {
    const k = String(key);
    if (memory.has(k)) return true;
    return fs.existsSync(entryPath(k));
  }

  /** Сохранить запись в кеш (файл + память). */
  function set(key, value, meta = {}, rawArtifact) {
    const k = String(key);
    const entry = makeEntry(k, value, meta, rawArtifact);
    const dir = entryDir(k);

    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(entryPath(k), entry);

    // Сырой артефакт рядом с записью — для воспроизводимости.
    if (rawArtifact !== undefined) {
      writeJsonAtomic(rawPath(k), rawArtifact);
    }

    memory.set(k, entry);
    return entry;
  }

  /** Инвалидировать запись по ключу (удалить файлы и из памяти). */
  function invalidate(key) {
    const k = String(key);
    memory.delete(k);
    const dir = entryDir(k);
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // не критично: запись уже нет в памяти
    }
    return true;
  }

  /** Очистить весь кеш (файлы + память). */
  function clear() {
    memory.clear();
    try {
      if (fs.existsSync(resolvedDir)) fs.rmSync(resolvedDir, { recursive: true, force: true });
    } catch {}
    return true;
  }

  return {
    cacheDir: resolvedDir,
    get,
    set,
    has,
    invalidate,
    clear,
  };
}

/**
 * Пример интеграции с gateway: обёртка, которая проверяет кеш до вызова
 * модели и записывает результат после получения. gateway остаётся
 * независимым — не импортирует cache.mjs. Передаются:
 *  - gateway — шлюз (уже созданный createGateway);
 *  - cache — созданный createCache;
 *  - getCacheMeta(opts) — извлекает метаданные ключа из опций запуска;
 *  - fetchResult({runId, gateway}) — возвращает результат модели после
 *    завершения прогона (например, gateway.result({runId})).
 */
export function wrapGatewayWithCache({ gateway, cache, getCacheMeta, fetchResult }) {
  async function run(opts) {
    const meta = getCacheMeta ? getCacheMeta(opts) : {};
    const key = cacheKey({
      promptOrInput: opts.input,
      modelRevision: meta.modelRevision,
      provider: meta.provider,
      gateway: meta.gateway,
      harness: meta.harness,
      config: opts.config,
      sampling: meta.sampling,
      seed: meta.seed,
      datasetVersion: meta.datasetVersion,
    });

    // Перед вызовом модели — попытка взять ответ из кеша.
    if (cache.has(key)) {
      const entry = cache.get(key);
      return {
        ok: true,
        cached: true,
        key,
        score: entry.value && entry.value.score !== undefined ? entry.value.score : entry.value,
        output: entry.value && entry.value.output !== undefined ? entry.value.output : entry.value,
        artifact: entry.rawArtifact,
        evaluatorVersion: entry.evaluatorVersion,
        createdAt: entry.createdAt,
      };
    }

    // Вызов модели через gateway ( без жёсткой зависимости от кэша ).
    const started = gateway.run(opts);
    if (!started.ok) return { ...started, cached: false, key };

    let result;
    try {
      result = await fetchResult({ runId: started.runId, gateway });
    } catch (error) {
      return { ok: false, cached: false, key, error: error.message, runId: started.runId };
    }

    // После получения результата — запись в кеш.
    if (result && result.ok) {
      cache.set(
        key,
        result,
        {
          modelRevision: meta.modelRevision,
          provider: meta.provider,
          gateway: meta.gateway,
          harness: meta.harness,
          config: opts.config,
          sampling: meta.sampling,
          seed: meta.seed,
          datasetVersion: meta.datasetVersion,
          evaluatorVersion: meta.evaluatorVersion,
          createdAt: new Date().toISOString(),
        },
        result.artifact,
      );
    }

    return { ...result, cached: false, key, runId: started.runId };
  }

  return {
    ...gateway,
    run,
  };
}
