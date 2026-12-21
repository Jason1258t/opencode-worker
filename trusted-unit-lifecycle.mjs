import { readFileSync } from 'node:fs';

const hex = /^[a-f0-9]{32}$/;
const positive = (value) => /^[1-9][0-9]*$/.test(String(value ?? ''));
const boot = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const unitName = (task, attempt) => `ocw-${task.id.replaceAll('-', '')}-${attempt.number}.service`;

/** Доказательство хранится только в защищённой БД контроллера, никогда в каталоге runner. */
export class TrustedUnitLifecycle {
  constructor(db, approval, { bootId = boot } = {}) {
    this.db = db;
    this.startScopes = new Set();
    this.approval = approval;
    this.bootId = bootId;
    db.exec(`CREATE TABLE IF NOT EXISTS trusted_unit_lifecycle (
      queue_id TEXT NOT NULL, attempt INTEGER NOT NULL, binding TEXT NOT NULL,
      boot_id TEXT NOT NULL, identity TEXT, cleanup_pending INTEGER NOT NULL DEFAULT 0, cleaned INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(queue_id, attempt));`);
  }
  unresolved(task, attempt, status) {
    if (!this.owns(task, attempt)) return;
    this.db.exec(`CREATE TABLE IF NOT EXISTS trusted_unit_diagnostic (
      queue_id TEXT NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY(queue_id,attempt));`);
    this.db
      .prepare(
        'INSERT INTO trusted_unit_diagnostic VALUES (?,?,?) ON CONFLICT(queue_id,attempt) DO UPDATE SET status=excluded.status',
      )
      .run(task.id, attempt.number, status);
  }
  /** Ограниченное восстановление только в стеке исходного запуска, не после рестарта. */
  async confirmStart(task, attempt, executor, acknowledged) {
    const scope = this.row(task, attempt)?.binding;
    if (!scope || !this.startScopes.has(scope)) {
      this.unresolved(task, attempt, 'startup-scope-unavailable');
      return false;
    }
    let pinned = null;
    try {
      for (let index = 0; index < 3; index++) {
        try {
          const state = await executor.inspect(attempt.unit);
          const identity = this.identity(state);
          if (identity && executor.startEvidence?.(attempt, state, acknowledged)) {
            if (pinned && pinned !== identity) break;
            pinned = identity;
            const again = await executor.inspect(attempt.unit);
            if (identity !== this.identity(again)) break;
            if (this.bind(task, attempt, again)) return true;
          }
        } catch {
          /* Временный отказ inspect не означает отказ runner. */
        }
        if (index < 2) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      this.unresolved(task, attempt, 'startup-identity-unconfirmed');
      return false;
    } finally {
      this.startScopes.delete(scope);
    }
  }
  binding(task, attempt) {
    const rule = this.approval(task, attempt);
    if (
      !rule ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(task.id ?? '') ||
      !Number.isSafeInteger(task.queueGeneration) ||
      task.queueGeneration < 1 ||
      !Number.isSafeInteger(attempt.number) ||
      attempt.number < 1 ||
      attempt.unit !== unitName(task, attempt)
    )
      return null;
    return JSON.stringify([
      task.project,
      task.devId,
      task.id,
      task.queueGeneration,
      attempt.number,
      attempt.unit,
      rule.fixtureId,
      rule.manifestSha256,
    ]);
  }
  owns(task, attempt) {
    const row = this.db
      .prepare('SELECT binding FROM trusted_unit_lifecycle WHERE queue_id=? AND attempt=?')
      .get(task.id, attempt.number);
    if (!row) return false;
    return (
      JSON.stringify(JSON.parse(row.binding).slice(0, 6)) ===
      JSON.stringify([task.project, task.devId, task.id, task.queueGeneration, attempt.number, attempt.unit])
    );
  }
  row(task, attempt, ownershipOnly = false) {
    const binding = this.binding(task, attempt);
    const row = this.db
      .prepare('SELECT * FROM trusted_unit_lifecycle WHERE queue_id=? AND attempt=?')
      .get(task.id, attempt.number);
    if (!row || row.boot_id !== this.bootId()) return null;
    if (ownershipOnly) {
      const expected = [task.project, task.devId, task.id, task.queueGeneration, attempt.number, attempt.unit];
      return JSON.stringify(JSON.parse(row.binding).slice(0, 6)) === JSON.stringify(expected) ? row : null;
    }
    return binding && row.binding === binding ? row : null;
  }
  prepare(task, attempt) {
    const binding = this.binding(task, attempt);
    if (!binding) return false;
    const bootId = this.bootId();
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(bootId)) throw new Error('Не подтверждён boot ID');
    const inserted = this.db
      .prepare(
        'INSERT INTO trusted_unit_lifecycle (queue_id,attempt,binding,boot_id) VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
      )
      .run(task.id, attempt.number, binding, bootId);
    if (inserted.changes) this.startScopes.add(binding);
    return Boolean(this.row(task, attempt)) && this.startScopes.has(binding);
  }
  identity(state) {
    if (
      !/^ocw-[a-f0-9]{32}-[1-9][0-9]*\.service$/.test(state.Id ?? '') ||
      state.LoadState !== 'loaded' ||
      state.RemainAfterExit !== 'yes' ||
      !hex.test(state.InvocationID ?? '') ||
      !positive(state.ExecMainPID) ||
      !positive(state.ExecMainStartTimestampMonotonic)
    )
      return null;
    return JSON.stringify([
      state.Id,
      state.InvocationID,
      String(state.ExecMainPID),
      String(state.ExecMainStartTimestampMonotonic),
    ]);
  }
  bind(task, attempt, state) {
    const row = this.row(task, attempt),
      identity = this.identity(state);
    if (row && !row.identity && !this.startScopes.has(row.binding)) return false;
    if (!row || row.cleaned || state.Id !== attempt.unit || !identity || (row.identity && row.identity !== identity))
      return false;
    this.db
      .prepare('UPDATE trusted_unit_lifecycle SET identity=? WHERE queue_id=? AND attempt=? AND identity IS NULL')
      .run(identity, task.id, attempt.number);
    return this.row(task, attempt)?.identity === identity;
  }
  matches(task, attempt, state, ownershipOnly = false) {
    const row = this.row(task, attempt, ownershipOnly);
    return Boolean(
      row && !row.cleaned && state.Id === attempt.unit && row.identity && row.identity === this.identity(state),
    );
  }
  success(task, attempt, state, presence) {
    return (
      this.matches(task, attempt, state) &&
      !task.cancelRequested &&
      presence === false &&
      state.ActiveState === 'active' &&
      state.SubState === 'exited' &&
      String(state.MainPID) === '0' &&
      state.Result === 'success' &&
      String(state.ExecMainCode) === '1' &&
      String(state.ExecMainStatus) === '0'
    );
  }
  /** Вызывается после durable finalization; повторная проверка не позволяет остановить заменённый unit. */
  async cleanup(task, attempt, executor) {
    const row = this.row(task, attempt, true);
    if (!row || row.cleaned) return Boolean(row?.cleaned);
    if (!row.identity) this.unresolved(task, attempt, 'cleanup-identity-unconfirmed');
    const saved = this.db
      .prepare('SELECT outcome FROM attempt_results WHERE task_id=? AND number=?')
      .get(task.id, attempt.number);
    if (!saved || !['completed', 'failed', 'cancelled'].includes(saved.outcome)) return false;
    const state = await executor.inspect(attempt.unit);
    if (
      row.cleanup_pending &&
      row.identity &&
      state.Id === attempt.unit &&
      state.LoadState === 'not-found' &&
      state.ActiveState === 'inactive' &&
      state.SubState === 'dead' &&
      String(state.MainPID) === '0' &&
      (await executor.runnerPresence(attempt, state)) === false
    ) {
      this.db
        .prepare('UPDATE trusted_unit_lifecycle SET cleaned=1 WHERE queue_id=? AND attempt=? AND identity=?')
        .run(task.id, attempt.number, row.identity);
      return true;
    }
    if (
      !row.identity ||
      row.identity !== this.identity(state) ||
      String(state.MainPID) !== '0' ||
      !['exited', 'dead', 'failed'].includes(state.SubState) ||
      (await executor.runnerPresence(attempt, state)) !== false
    )
      return false;
    this.db
      .prepare('UPDATE trusted_unit_lifecycle SET cleanup_pending=1 WHERE queue_id=? AND attempt=? AND identity=?')
      .run(task.id, attempt.number, row.identity);
    await executor.stop(attempt.unit);
    this.db
      .prepare('UPDATE trusted_unit_lifecycle SET cleaned=1 WHERE queue_id=? AND attempt=? AND identity=?')
      .run(task.id, attempt.number, row.identity);
    return true;
  }
}
