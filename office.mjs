/**
 * office.mjs
 *
 * Брокер долговечных операций офиса профильных исполнителей (задача #816).
 *
 * Агент в dev-песочнице передаёт ограниченную внешнюю операцию ответственному
 * исполнителю и получает доказуемый результат. Полномочия обеспечиваются
 * сервисом и политикой, а не текстом роли агента. Произвольный shell, путь, env,
 * SSH и systemctl из заявки не исполняются.
 *
 * Не строит второй трекер: состояние хранится в追加-only файлах рядом с attempt
 * (журнал операций + аудит), а отчёт возвращается в исходную dev-задачу.
 *
 * Состояния заявки:
 *   requested → validated → awaiting_approval → accepted → running →
 *   succeeded | failed | reconciling.
 * - Повторный operationId с тем же payload возвращает прежний результат
 *   (дедупликация); с иным payload отвергается.
 * - Срок действия (expiry); истёкшие заявки помечаются и не запускаются.
 * - Потеря ответа не означает, что эффекта не было: reconcile() опрашивает
 *   внешнюю систему и восстанавливает состояние. exactly-once не обещается без
 *   поддержки внешней системы.
 * - Отмена допустима только до необратимого шага (до running включительно
 *   отменить нельзя,running/завершённое — только через примитив восстановления).
 * - Артефакты проверяются по дайджесту; наличие дайджеста не заменяет доверия
 *   к содержимому — недоверенный код выполняется в изолированной среде.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const TERMINAL = new Set(['succeeded', 'failed']);
const CANCELLABLE = new Set(['requested', 'validated', 'awaiting_approval', 'accepted']);
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // сутки по умолчанию

/** Допустимые типы операций и цели. Заполняется владельцем под свою политику. */
export const defaultPolicy = {
  operations: {
    stand_check: { requiresApproval: false, terminalStates: ['succeeded', 'failed'] },
    delivery: { requiresApproval: false },
    maintenance: { requiresApproval: true },
  },
  targets: { stand: true, delivery: true, maintenance: true },
  maxParams: 16,
};

/** Ошибка политики/контракта операции. */
export class OperationError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
    this.name = 'OperationError';
  }
}

/** Текущее время в мс. */
function now() {
  return Date.now();
}

/** Хеш payload заявки: дедупликация по идентичному содержимому. */
function payloadHash(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** Атомарная запись JSON (запись во временный файл + переименование). */
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

/** Допустимая операция: тип и цель в allowlist, параметры в пределах лимита. */
function validateContract(input, policy) {
  const problems = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) problems.push('заявка должна быть объектом');
  else {
    const required = ['operationId', 'project', 'operation', 'targetEnv'];
    for (const field of required) {
      if (typeof input[field] !== 'string' || !input[field]) problems.push(`отсутствует обязательное поле ${field}`);
    }
    if (typeof input.operationId === 'string' && !/^[A-Za-z0-9._-]{3,64}$/.test(input.operationId))
      problems.push('operationId: 3–64 символов [A-Za-z0-9._-]');
    if (typeof input.operation === 'string' && !(policy.operations ?? {})[input.operation])
      problems.push(`операция ${input.operation} не в allowlist`);
    if (typeof input.targetEnv === 'string' && !(policy.targets ?? {})[input.targetEnv])
      problems.push(`цель ${input.targetEnv} не в allowlist`);
    if (input.params && Object.keys(input.params).length > (policy.maxParams ?? 16))
      problems.push(`параметров больше лимита ${policy.maxParams ?? 16}`);
    // Произвольный shell/путь/env/SSH/systemctl не проходят через заявку.
    for (const key of Object.keys(input.params ?? {})) {
      const low = String(key).toLowerCase();
      if (/shell|exec|systemctl|ssh|sudo|env|path/.test(low))
        problems.push(`параметр ${key}: зарезервированное имя, недопустимо в заявке`);
    }
    if (input.expiry != null) {
      const ms = typeof input.expiry === 'number' ? input.expiry : Date.parse(String(input.expiry));
      if (!Number.isFinite(ms)) problems.push('expiry: некорректное время');
    }
  }
  if (problems.length) throw new OperationError(problems.join('; '), 'contract');
}

/** Безопасность дайджеста артефакта: дайджест не заменяет доверия к содержимому. */
export function verifyArtifactDigest(artifact, actualBytes) {
  if (!artifact || !artifact.digest) return { ok: false, reason: 'артефакт без дайджеста' };
  const expected = String(artifact.digest).replace(/^sha256:/, '');
  const actual = createHash('sha256').update(actualBytes).digest('hex');
  if (actual !== expected)
    return {
      ok: false,
      reason: `дайджест артефакта не совпал: ожидалось ${expected.slice(0, 12)}, получено ${actual.slice(0, 12)}`,
    };
  return { ok: true };
}

/** Проверка отсутствия обхода пути при распаковке/проверке артефакта. */
export function safeArtifactPath(root, file) {
  const resolved = fs.realpathSync(path.resolve(root, file));
  const rootResolved = fs.realpathSync(root);
  if (!resolved.startsWith(rootResolved + path.sep) && resolved !== rootResolved)
    throw new OperationError('артефакт выходит за пределы корня распаковки', 'traversal');
  return resolved;
}

export class DurableOperations {
  constructor({ dir, ttlMs = DEFAULT_TTL_MS, policy = defaultPolicy } = {}) {
    if (!dir) throw new Error('нужен каталог состояния операций');
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.ttlMs = ttlMs;
    this.policy = policy;
  }

  file(operationId) {
    return path.join(this.dir, `${operationId}.json`);
  }
  auditFile() {
    return path.join(this.dir, 'audit.jsonl');
  }

  /** Добавить запись аудита (не рефлексирует на работу при сбое записи). */
  audit(entry) {
    try {
      const line = JSON.stringify({ at: now(), ...entry });
      fs.appendFileSync(this.auditFile(), `${line}\n`, { mode: 0o600 });
    } catch {
      /* Аудит — наблюдение: его отсутствие не должно ронять операцию. */
    }
  }

  /** Прочитать запись операции. */
  read(operationId) {
    try {
      return JSON.parse(fs.readFileSync(this.file(operationId), 'utf8'));
    } catch {
      return null;
    }
  }

  /** Записать запись операции атомарно. */
  write(record) {
    writeJson(this.file(record.operationId), record);
    return record;
  }

  /** Создать заявку. Повтор operationId с тем же payload возвращает существующую;
   *  с иным payload — отказ. */
  createOperation(input) {
    validateContract(input, this.policy);
    const operationId = input.operationId;
    const hash = payloadHash({
      project: input.project,
      taskRef: input.taskRef,
      attempt: input.attempt,
      sandbox: input.sandbox,
      operation: input.operation,
      targetEnv: input.targetEnv,
      artifact: input.artifact,
      params: input.params,
      expectedStateVersion: input.expectedStateVersion,
      policyVersion: input.policyVersion,
      approvalRef: input.approvalRef,
    });
    const existing = this.read(operationId);
    if (existing) {
      this.audit({
        op: 'create',
        operationId,
        outcome: existing.payloadHash === hash ? 'duplicate-same' : 'duplicate-diff',
      });
      if (existing.payloadHash !== hash) {
        throw new OperationError(`operationId ${operationId} уже используется с иным payload`, 'duplicate');
      }
      // Идентичная заявка: вернуть прежнюю запись (дедупликация), не создавая нового эффекта.
      return { ...existing, dedup: true };
    }
    const expiryMs =
      typeof input.expiry === 'number'
        ? input.expiry
        : input.expiry
          ? Date.parse(String(input.expiry))
          : now() + this.ttlMs;
    const record = {
      operationId,
      project: input.project,
      taskRef: input.taskRef ?? null,
      attempt: input.attempt ?? null,
      sandbox: input.sandbox ?? null,
      operation: input.operation,
      targetEnv: input.targetEnv,
      artifact: input.artifact ?? null,
      params: input.params ?? {},
      expiry: new Date(expiryMs).toISOString(),
      expectedStateVersion: input.expectedStateVersion ?? null,
      policyVersion: input.policyVersion ?? null,
      approvalRef: input.approvalRef ?? null,
      payloadHash: hash,
      state: 'requested',
      result: null,
      error: null,
      attempts: [],
      createdAt: new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
      completedAt: null,
      cancelled: false,
      cancelReason: null,
    };
    const requiresApproval =
      Boolean((this.policy.operations ?? {})[input.operation]?.requiresApproval) && !input.approvalRef;
    this.write(record);
    this.audit({ op: 'create', operationId, state: 'requested', requiresApproval });
    return { ...record, dedup: false };
  }

  /** Перевести в validated: проверка политики, лимитов, требования approval. */
  validateOperation(operationId, { policyVersion, by } = {}) {
    const record = this.read(operationId);
    if (!record) throw new OperationError(`операция ${operationId} не найдена`, 'not-found');
    if (record.state !== 'requested' && record.state !== 'validated')
      throw new OperationError(`операция ${operationId} в состоянии ${record.state}`, 'invalid-transition');
    if (policyVersion && record.policyVersion && policyVersion !== record.policyVersion)
      throw new OperationError('policyVersion не совпадает с заявкой', 'policy');
    const opPolicy = (this.policy.operations ?? {})[record.operation];
    if (!opPolicy) throw new OperationError(`операция ${record.operation} не разрешена`, 'policy');
    if (record.expiry && new Date(record.expiry).getTime() <= now())
      throw new OperationError(`операция ${operationId} истекла`, 'expired');
    const needsApproval = Boolean(opPolicy.requiresApproval) && !record.approvalRef;
    let next;
    if (record.state === 'requested') next = 'validated';
    else if (record.state === 'validated') next = needsApproval ? 'awaiting_approval' : 'accepted';
    const updated = { ...record, state: next, updatedAt: new Date(now()).toISOString() };
    this.write(updated);
    this.audit({ op: 'validate', operationId, state: next, by });
    return updated;
  }

  /** Одобрить заявку, требующую approval. */
  approveOperation(operationId, { approval, by } = {}) {
    const record = this.read(operationId);
    if (!record) throw new OperationError(`операция ${operationId} не найдена`, 'not-found');
    if (record.state !== 'awaiting_approval')
      throw new OperationError(`операция ${operationId} не ожидает одобрения (${record.state})`, 'invalid-transition');
    if (!approval) throw new OperationError('необходим approval reference', 'approval');
    const updated = {
      ...record,
      state: 'accepted',
      approvalRef: record.approvalRef || approval,
      updatedAt: new Date(now()).toISOString(),
    };
    this.write(updated);
    this.audit({ op: 'approve', operationId, state: 'accepted', by });
    return updated;
  }

  /** Принять заявку к исполнению (accepted). */
  acceptOperation(operationId, { by } = {}) {
    const record = this.read(operationId);
    if (!record) throw new OperationError(`операция ${operationId} не найдена`, 'not-found');
    if (record.state !== 'accepted')
      throw new OperationError(`операция ${operationId} не принята (${record.state})`, 'invalid-transition');
    if (record.expiry && new Date(record.expiry).getTime() <= now())
      throw new OperationError(`операция ${operationId} истекла`, 'expired');
    const updated = { ...record, updatedAt: new Date(now()).toISOString() };
    this.write(updated);
    this.audit({ op: 'accept', operationId, by });
    return updated;
  }

  /** Выполнить операцию: running → succeeded/failed. effect — ограниченное действие,
   *  переданное вызывающим; брокер не исполняет произвольный shell. */
  async runOperation(operationId, effect, { by } = {}) {
    const record = this.read(operationId);
    if (!record) throw new OperationError(`операция ${operationId} не найдена`, 'not-found');
    if (TERMINAL.has(record.state)) return { ...record, dedup: true }; // ужеTerminal: повтор не запускает эффект снова
    if (record.state !== 'accepted')
      throw new OperationError(
        `операция ${operationId} не принята к исполнению (${record.state})`,
        'invalid-transition',
      );
    if (record.expiry && new Date(record.expiry).getTime() <= now())
      throw new OperationError(`операция ${operationId} истекла`, 'expired');
    if (typeof effect !== 'function')
      throw new OperationError('effect должен быть функцией ограниченного действия', 'contract');
    const attempt = { state: 'running', at: new Date(now()).toISOString(), by, effect: record.operation };
    const running = {
      ...record,
      state: 'running',
      attempts: [...record.attempts, attempt],
      updatedAt: new Date(now()).toISOString(),
    };
    this.write(running);
    this.audit({ op: 'run', operationId, state: 'running', by });
    try {
      const outcome = await effect();
      const result = {
        ok: outcome.ok !== false,
        verdict: outcome.verdict ?? (outcome.ok === false ? 'failed' : 'passed'),
        summary: outcome.summary ?? null,
        artifacts: outcome.artifacts ?? [],
        at: new Date(now()).toISOString(),
      };
      const completed = {
        ...running,
        state: 'succeeded',
        result,
        error: null,
        completedAt: new Date(now()).toISOString(),
        updatedAt: new Date(now()).toISOString(),
      };
      this.write(completed);
      this.audit({ op: 'run', operationId, state: 'succeeded', by, result: result.verdict });
      return completed;
    } catch (error) {
      const failed = {
        ...running,
        state: 'failed',
        result: null,
        error: error instanceof Error ? error.message : String(error),
        completedAt: new Date(now()).toISOString(),
        updatedAt: new Date(now()).toISOString(),
      };
      this.write(failed);
      this.audit({ op: 'run', operationId, state: 'failed', by, error: failed.error });
      return failed;
    }
  }

  /** Отменить заявку: только до необратимого шага. */
  cancelOperation(operationId, { reason, by } = {}) {
    const record = this.read(operationId);
    if (!record) throw new OperationError(`операция ${operationId} не найдена`, 'not-found');
    if (TERMINAL.has(record.state))
      throw new OperationError(`операция ${operationId} уже завершена (${record.state})`, 'invalid-transition');
    if (!CANCELLABLE.has(record.state))
      throw new OperationError(
        `операция ${operationId} в неотменяемом состоянии (${record.state})`,
        'invalid-transition',
      );
    const updated = {
      ...record,
      cancelled: true,
      cancelReason: reason ?? null,
      state: 'cancelled',
      completedAt: new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
    };
    this.write(updated);
    this.audit({ op: 'cancel', operationId, state: 'cancelled', reason, by });
    return updated;
  }

  /** Примитив восстановления после потери ответа: опросить внешнюю систему
   *  (probe) и привести состояние в соответствие с фактическим результатом.
   *  exactly-once не обещается: если внешняя система не поддерживает理查,
   *  операция переводится в reconciling и требует ручной проверки. */
  async reconcile(operationId, { probe, by } = {}) {
    const record = this.read(operationId);
    if (!record) throw new OperationError(`операция ${operationId} не найдена`, 'not-found');
    if (TERMINAL.has(record.state) && record.state !== 'reconciling') return record; // уже окончательно известно
    const reconciling = { ...record, state: 'reconciling', updatedAt: new Date(now()).toISOString() };
    this.write(reconciling);
    this.audit({ op: 'reconcile', operationId, state: 'reconciling', by });
    if (typeof probe !== 'function') {
      const pending = { ...reconciling, error: 'не задан probe внешней системы' };
      this.write(pending);
      this.audit({ op: 'reconcile', operationId, state: 'reconciling', by, error: pending.error });
      return pending;
    }
    try {
      const actual = await probe();
      const state = actual.state || (actual.ok !== false ? 'succeeded' : 'failed');
      if (!TERMINAL.has(state))
        throw new OperationError(`внешняя система вернула неокончательное состояние ${state}`, 'probe');
      const completed = {
        ...reconciling,
        state,
        result: actual.result ?? {
          ok: state === 'succeeded',
          verdict: state,
          summary: 'восстановлено через reconcile',
          artifacts: [],
          at: new Date(now()).toISOString(),
        },
        error: state === 'failed' ? (actual.error ?? null) : null,
        completedAt: new Date(now()).toISOString(),
        updatedAt: new Date(now()).toISOString(),
      };
      this.write(completed);
      this.audit({ op: 'reconcile', operationId, state, by });
      return completed;
    } catch (error) {
      const pending = {
        ...reconciling,
        error: `reconcile не удался: ${error instanceof Error ? error.message : String(error)}`,
      };
      this.write(pending);
      this.audit({ op: 'reconcile', operationId, state: 'reconciling', by, error: pending.error });
      return pending;
    }
  }

  /** Список записей с фильтрами по состоянию и времени. */
  list({ state, since, until } = {}) {
    const out = [];
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const record = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
          if (state && record.state !== state) continue;
          if (since && new Date(record.updatedAt ?? 0).getTime() < new Date(since).getTime()) continue;
          if (until && new Date(record.updatedAt ?? 0).getTime() > new Date(until).getTime()) continue;
          out.push(record);
        } catch {
          /* пропускаем битой файл */
        }
      }
    } catch {
      /* каталога ещё нет */
    }
    out.sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
    return out;
  }

  /** Истёкшие незавершённые заявки. */
  expired() {
    const ms = now();
    return this.list().filter((r) => !TERMINAL.has(r.state) && r.expiry && new Date(r.expiry).getTime() <= ms);
  }
}
