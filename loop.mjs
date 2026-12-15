/**
 * Повтор одного проваленного шага без прогресса: тот же сбой снова и снова, а коммитов и успешных
 * проверок между повторами нет. Такой запуск бессмысленен: автоматический повтор запрещён, попытка
 * финализируется, снимок сохраняется, владельцу уходит уведомление.
 *
 * Прогрессом считаются только завершённые проверки, коммиты и операции Git: вызовы инструментов сами
 * по себе не двигают задачу, иначе зацикливание на одном шаге никогда не распозналось бы.
 */

/** Подпись шага: стадия, подробность и код причины без номеров и времени. */
export function signature(entry) {
  const detail = String(entry?.detail ?? entry?.tool ?? entry?.event ?? '')
    .toLowerCase()
    .replace(/\d+/g, '#')
    .slice(0, 200);
  const cause = entry?.error?.cause?.code ?? entry?.error?.code ?? '';
  return [entry?.stage ?? 'unknown', detail, cause].filter(Boolean).join('|');
}

/** Сбои по попыткам в порядке событий: подпись, прогресс до сбоя и сама запись. */
export function collectFailures(attempts) {
  const failures = [];
  let progress = 0;
  for (const attempt of attempts ?? []) {
    for (const entry of attempt.journal ?? []) {
      if (entry?.status === 'error') {
        // Итог попытки (finalize) — сводка, а не шаг; сбой до старта агента (pre) — внешних действий не было;
        // гибель unit (systemd) — исход попытки, у разных сбоёв он одинаковый. Их повтор без прогресса — не
        // зацикливание агента: повтор до запуска модели безопасен и ограничен maxAttempts, а итог виден
        // по другим записям.
        if (entry.event === 'finalize' || entry.pre || entry.stage === 'systemd') continue;
        failures.push({
          attempt: attempt.number,
          at: entry.at ?? null,
          progress,
          signature: signature(entry),
          stage: entry.stage ?? 'unknown',
          detail: entry.detail ?? entry.event ?? '',
          error: entry.error ?? null,
        });
        continue;
      }
      if (entry?.status !== 'ok') continue;
      // Прогресс — только завершённые проверки и операции Git
      if (entry.stage === 'check' || entry.stage === 'git') progress++;
    }
    progress += Number(attempt.commits ?? 0);
  }
  return failures;
}

/**
 * Есть ли повтор одного шага без прогресса.
 * threshold — сколько повторов считать зацикливанием (по умолчанию два: первый сбой и его повтор).
 */
export function detectLoop(attempts, { threshold = 2 } = {}) {
  const failures = collectFailures(attempts);
  const groups = new Map();
  for (const failure of failures) {
    const list = groups.get(failure.signature) ?? [];
    list.push(failure);
    groups.set(failure.signature, list);
  }
  let worst = null;
  for (const [key, list] of groups) {
    if (list.length < threshold) continue;
    // Прогресс между первым и последним повтором: если его не было — шаг повторяется вхолостую
    const grew = list.at(-1).progress > list[0].progress;
    if (grew) continue;
    const candidate = {
      detected: true,
      signature: key,
      repeats: list.length,
      attempts: [...new Set(list.map((f) => f.attempt))],
      stage: list.at(-1).stage,
      detail: list.at(-1).detail,
      endpoint: list.at(-1).error?.endpoint ?? null,
      status: list.at(-1).error?.status ?? null,
      cause: list.at(-1).error?.cause ?? null,
      firstAt: list[0].at,
      lastAt: list.at(-1).at,
    };
    if (!worst || candidate.repeats > worst.repeats) worst = candidate;
  }
  if (!worst)
    return {
      detected: false,
      repeats: 0,
      attempts: [],
      reason: 'Один и тот же шаг без прогресса не повторялся',
    };
  const where = worst.attempts.map((n) => `попытка ${n}`).join(', ');
  worst.reason = `Один и тот же шаг (${worst.stage}: ${worst.detail || 'без подробностей'}) повторился ${worst.repeats} раз без прогресса — ${where}${
    worst.endpoint ? `; адрес ${worst.endpoint}` : ''
  }${worst.cause?.code ? `; причина ${worst.cause.code}` : ''}`;
  return worst;
}

/** Внутренние повторы OpenCode не создают новую попытку worker и требуют отдельного предела. */
export class SessionFailureGuard {
  constructor(threshold = 3) {
    this.threshold = threshold;
    this.sessions = new Map();
    this.positions = new Map();
  }

  accept(event) {
    const sid = event?.data?.sessionID;
    if (!sid) return null;
    const type = String(event.type ?? '').replace(/^session\./, '');
    if (!['tool.success', 'step.ended', 'step.failed'].includes(type)) return null;
    const seq = event.durable?.seq;
    if (Number.isInteger(seq)) {
      if (seq <= (this.positions.get(sid) ?? -1)) return null;
      this.positions.set(sid, seq);
    }
    if (type === 'tool.success' || type === 'step.ended') {
      this.sessions.delete(sid);
      return null;
    }
    if (type !== 'step.failed') return null;
    const key = event.data.messageID ?? event.id;
    if (!key) return null;
    const state = this.sessions.get(sid) ?? { failures: new Set(), notified: false };
    this.sessions.set(sid, state);
    if (state.notified || state.failures.has(key)) return null;
    state.failures.add(key);
    if (state.failures.size < this.threshold) return null;
    state.notified = true;
    return { sessionId: sid, count: state.failures.size };
  }
}

/** Тишина дочернего исполнителя: транспортный keepalive не заменяет полезную работу модели. */
export class SessionSilenceGuard {
  constructor({ timeoutMs = 600000, now = Date.now } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('childIdleTimeoutMs должен быть положительным');
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.sessions = new Map();
  }

  /** Только подтверждённые дочерние сессии; регистрация старой сессии сама не запускает таймер. */
  register(sessionId) {
    if (!this.sessions.has(sessionId))
      this.sessions.set(sessionId, {
        running: false,
        lastUseful: 0,
        tools: new Set(),
        seq: -1,
        seen: new Set(),
        notified: false,
      });
  }

  accept(event, { replay = false } = {}) {
    const data = event?.data;
    const state = this.sessions.get(data?.sessionID);
    if (!state || typeof event.type !== 'string') return;
    const seq = event.durable?.seq;
    if (Number.isInteger(seq)) {
      if (seq <= state.seq) return;
      state.seq = seq;
    } else if (event.id) {
      if (state.seen.has(event.id)) return;
      state.seen.add(event.id);
      if (state.seen.size > 512) state.seen.delete(state.seen.values().next().value);
    }
    const type = event.type.replace(/^session\./, '');
    const at = replay && Number.isFinite(event.created) ? Math.min(this.now(), event.created) : this.now();
    if (['execution.succeeded', 'execution.failed', 'execution.interrupted', 'error'].includes(type)) {
      state.running = false;
      state.tools.clear();
      return;
    }
    if (type === 'execution.started' || (type === 'created' && !replay)) {
      state.running = true;
      state.lastUseful = at;
      state.notified = false;
      return;
    }
    if (!state.running) return;
    const toolId = data.id ?? data.toolCallID;
    if (type === 'tool.called' && toolId) state.tools.add(toolId);
    if (['tool.success', 'tool.failed'].includes(type) && toolId) state.tools.delete(toolId);
    const useful =
      [
        'model.selected',
        'step.started',
        'step.streamed',
        'step.ended',
        'step.failed',
        'tool.called',
        'tool.success',
        'tool.failed',
      ].includes(type) ||
      (/^(text|reasoning|tool\.input)\.(started|ended|delta)$/.test(type) &&
        (!type.endsWith('.delta') || Boolean(data.delta))) ||
      (type === 'tool.progress' && Boolean(data.metadata?.output || data.metadata?.title));
    if (!useful) return;
    if (replay && at <= state.lastUseful) return;
    state.lastUseful = Math.max(state.lastUseful, at);
    state.notified = false;
  }

  /** Один сигнал на период тишины; выполняющийся внешний инструмент ограничивается своим таймаутом. */
  check() {
    const now = this.now();
    const stalled = [];
    for (const [sessionId, state] of this.sessions) {
      if (!state.running || state.tools.size || state.notified) continue;
      const idleMs = now - state.lastUseful;
      if (idleMs < this.timeoutMs) continue;
      state.notified = true;
      stalled.push({ sessionId, reason: 'silence', idleMs, timeoutMs: this.timeoutMs });
    }
    return stalled;
  }
}
