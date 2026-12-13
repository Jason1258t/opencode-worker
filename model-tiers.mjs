/** Статическая политика сложности; обоснование и источники — MODEL-TIERS.md. */
export const modelTiers = {
  S: ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash'],
  A: ['minimaxai/minimax-m3.1-flash', 'thinkingmachines/inkling-2-small'],
  B: ['nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning'],
  C: ['nvidia/nemotron-3.5-bolt-e4b'],
};

/** Тиры в порядке убывания приоритета (S — высший). */
export const TIER_ORDER = ['S', 'A', 'B', 'C'];

/** Типы, доступные второму слоту FreeLLMAPI (обязательный S остаётся у NVIDIA). */
export const FREELLM_TIERS = ['A', 'B', 'C'];

/** Ранг тира: S=0, A=1, B=2, C=3 (чем меньше — выше качество). */
export function tierRank(tier) {
  return TIER_ORDER.indexOf(tier) ?? TIER_ORDER.length;
}

/** Тир разрешён для FreeLLMAPI: только A, B, C. */
export function freellmapiTierAllowed(tier) {
  return FREELLM_TIERS.includes(tier);
}

/**
 * Модели подписки для сайта (виджет «Модели воркера»): статический тирлист с провайдером из префикса id
 * и доступностью по последней проверке тиров. Включена та, что выбрана тиром (делегация), совпадает
 * с настроенной моделью или ответила на контрольный запрос; непроверенная остаётся выключенной.
 */
export function subscriptionModels({ delegation, current } = {}) {
  const selected = new Set(
    Object.values(delegation ?? {})
      .map((entry) => entry?.id)
      .filter(Boolean),
  );
  const probed = new Map();
  for (const entry of Object.values(delegation ?? {})) {
    for (const check of entry?.checked ?? []) probed.set(check.id, Boolean(check.ok));
  }
  // current — полное имя OpenCode (nvidia/<id каталога>); в тирлисте — id каталога.
  const currentId = String(current ?? '').replace(/^nvidia\//, '');
  return Object.entries(modelTiers).flatMap(([tier, ids]) =>
    ids.map((id) => ({
      id,
      name: id,
      provider: id.split('/')[0] ?? '',
      tier,
      enabled: selected.has(id) || id === currentId || probed.get(id) === true,
    })),
  );
}

/** Сначала вниз; B/C после исчерпания нижних пробуют один тир выше исходного. */
export function tierCandidates(requested) {
  const tiers = Object.keys(modelTiers);
  const index = tiers.indexOf(requested);
  if (index < 0) throw new Error('modelTier: S, A, B или C');
  const order = tiers.slice(index);
  if (index >= 2) order.push(tiers[index - 1]);
  return order.flatMap((tier) => modelTiers[tier].map((id) => ({ id, tier })));
}

/**
 * Один ответ на контрольный запрос с жёстким верхним пределом по времени.
 * promise — проверка одного кандидата; deadlineAt — абсолютный момент, до которого
 * надо уложиться. Возвращает результат или { ok: false, detail } при превышении.
 */
async function raceWithDeadline(promise, deadlineAt, label) {
  const remaining = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
  if (remaining <= 0) return { ok: false, detail: `дедлайн истёк до пробы ${label}` };
  if (!Number.isFinite(remaining)) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`дедлайн: ${label} не уложился`)), remaining);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Контрольный запрос одного кандидата.
 * check — функция, возвращающая Promise<{ ok, detail }>; deadlineAt — абсолютный дедлайн.
 * Возвращает { id, tier, ok, detail, durationMs }.
 */
async function probeCandidate({ id, tier, check, deadlineAt }) {
  const started = Date.now();
  let result;
  try {
    result = await raceWithDeadline(check(id), deadlineAt, id);
  } catch (e) {
    result = { ok: false, detail: e.message || 'проверка прервана' };
  }
  return { id, tier, ok: Boolean(result.ok), detail: result.detail || '', durationMs: Date.now() - started };
}

/**
 * Проверка кандидатов одного тира с ограниченной параллельностью и общим дедлайном.
 * Кандидаты, отсутствующие в каталоге, пропускаются без пробы.
 * Возвращает удачную проверку с лучшим приоритетом (первую по порядку тиров) или null-подобный
 * результат «пауза», если все пробы провалились или время вышло.
 * `checked` — все испытанные кандидаты с результатами для прогресса.
 */
export async function selectTierModel({ requested, catalog, check, deadlineAt, concurrency = 2, onProgress } = {}) {
  const candidates = tierCandidates(requested).filter((c) => catalog.includes(c.id));
  const failures = [];
  const checked = [];
  const active = new Set();
  const successes = [];
  let next = 0;

  const launch = () => {
    // Удачная проба уже есть: кандидатов ниже по приоритету не запускаем — иначе быстрая модель худшего
    // тира вытеснит медленную, но доступную модель запрошенного тира.
    while (next < candidates.length && active.size < concurrency && !successes.length) {
      const index = next++;
      const candidate = candidates[index];
      const p = probeCandidate({ id: candidate.id, tier: candidate.tier, check, deadlineAt })
        .then((entry) => {
          checked.push(entry);
          if (entry.ok) successes.push({ index, candidate, entry });
          onProgress?.(entry);
          return entry;
        })
        .finally(() => active.delete(p));
      active.add(p);
    }
  };

  launch();
  while (active.size > 0) {
    await Promise.race([...active]);
    launch();
  }

  for (const entry of checked) {
    if (!entry.ok) failures.push(`${entry.id}: ${entry.detail}`);
  }

  if (successes.length) {
    const { candidate } = successes.sort((a, b) => a.index - b.index)[0];
    const tiers = Object.keys(modelTiers);
    const direction =
      candidate.tier === requested
        ? 'тот же тир'
        : tiers.indexOf(candidate.tier) > tiers.indexOf(requested)
          ? 'понижение'
          : 'повышение';
    return {
      ...candidate,
      requested,
      failures,
      checked,
      detail: `${direction}: ${requested} → ${candidate.tier}, ${candidate.id}`,
    };
  }
  return {
    requested,
    failures,
    checked,
    detail: `Пауза: для тира ${requested} нет доступных разрешённых моделей`,
  };
}
