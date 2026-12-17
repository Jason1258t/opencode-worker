/**
 * Реестр манифестов бенчей: регистрация, поиск по id, проверка совместимости
 * с моделью, ролями, задачами и средой.
 */
import { loadManifest } from './manifest.mjs';

const manifests = new Map(); // id → manifest
const byPath = new Map(); // путь файла → id

/**
 * Зарегистрировать манифест в реестре.
 * source — строка-источник (путь файла или строка описания), для отладки и отмены регистрации по пути.
 * Возвращает { ok, id, errors }.
 */
export function register(manifest, { source } = {}) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, id: null, errors: ['манифест должен быть объектом'] };
  }
  const id = manifest.id;
  if (typeof id !== 'string' || !id.trim()) {
    return { ok: false, id: null, errors: ['манифест без поля id не может быть зарегистрирован'] };
  }
  if (manifests.has(id)) {
    return { ok: false, id, errors: [`бенч с id «${id}» уже зарегистрирован`] };
  }
  manifests.set(id, manifest);
  if (source) byPath.set(String(source), id);
  return { ok: true, id, errors };
}

/** Загрузить манифест из файла и зарегистрировать его. Путь файла — источник. */
export function load(file) {
  const result = loadManifest(file);
  if (!result.ok || !result.manifest) return { ok: false, id: null, errors: result.errors };
  return register(result.manifest, { source: file });
}

/** Получить манифест по id. */
export function get(id) {
  return manifests.get(String(id)) ?? null;
}

/** Все зарегистрированные id бенчей. */
export function ids() {
  return [...manifests.keys()];
}

/** Все зарегистрированные манифесты. */
export function all() {
  return [...manifests.values()];
}

/** Отменить регистрацию по id или по пути файла. */
export function unregister(idOrPath) {
  const key = String(idOrPath);
  let id = key;
  if (!manifests.has(key)) {
    id = byPath.get(key) ?? null;
    if (!id) return false;
  }
  manifests.delete(id);
  for (const [pathKey, registeredId] of byPath) {
    if (registeredId === id) byPath.delete(pathKey);
  }
  return true;
}

/** Очистить весь реестр. */
export function clear() {
  manifests.clear();
  byPath.clear();
}

/**
 * Проверить, применим ли манифест к данной модели/ролям/задачам/среде.
 * Возвращает { compatible, skipReason }.
 *
 * Проверки:
 *  - роль манифеста совпадает с ролью модели или входит в список допустимых ролей;
 *  - модель обладает всеми capabilities манифеста;
 *  - задачи манифеста (если заданы) пересекаются с задачами модели;
 *  - требования изоляции манифеста не превышают возможности среды.
 */
export function isCompatible(manifest, { model, roles, tasks, environment } = {}) {
  const skip = (reason) => ({ compatible: false, skipReason: reason });
  const ok = () => ({ compatible: true, skipReason: '' });

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return skip('манифест не задан');

  const role = manifest.role;
  const modelRole = model && model.role ? String(model.role) : '';
  const allowedRoles = Array.isArray(roles) ? roles : [];
  if (role && modelRole && role !== modelRole && !allowedRoles.includes(role))
    return skip(`роль «${role}» не совпадает с ролью модели «${modelRole}» и не входит в допустимые роли`);

  const requiredCaps = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  const modelCaps = Array.isArray(model && model.capabilities) ? model.capabilities : [];
  const missing = requiredCaps.filter((cap) => !modelCaps.includes(cap));
  if (missing.length) return skip(`модель не обладает способностью: ${missing.join(', ')}`);

  const requiredTasks = Array.isArray(manifest.tasks) ? manifest.tasks : [];
  const modelTasks = Array.isArray(tasks) ? tasks : [];
  if (requiredTasks.length && modelTasks.length) {
    const missingTasks = requiredTasks.filter((task) => !modelTasks.includes(task));
    if (missingTasks.length) return skip(`модель не решает задачи: ${missingTasks.join(', ')}`);
  }

  const isolation = manifest.isolation;
  const env = environment && typeof environment === 'object' && !Array.isArray(environment) ? environment : {};
  if (isolation && typeof isolation === 'object' && !Array.isArray(isolation)) {
    if (isolation.network === true && env.network === false)
      return skip('бенч требует сетевой доступ, но среда его не предоставляет');
    if (isolation.files === true && env.files === false)
      return skip('бенч требует доступ к файлам, но среда его не предоставляет');
    if (isolation.worktree === true && env.worktree === false)
      return skip('бенч требует worktree, но среда его не предоставляет');
  }

  if (manifest.skipReason && typeof manifest.skipReason === 'string' && manifest.skipReason.trim())
    return skip(manifest.skipReason.trim());

  return ok();
}

/**
 * Найти все совместимые манифесты из реестра для заданных модели/ролей/задач/среды.
 * Возвращает массив { id, manifest, compatible, skipReason }.
 */
export function findCompatible(context) {
  return ids().map((id) => {
    const manifest = manifests.get(id);
    const result = isCompatible(manifest, context);
    return { id, manifest, ...result };
  });
}
