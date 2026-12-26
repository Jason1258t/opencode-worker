import type { ModelEntry } from './matrix'
import { chainError, routeFields, type Route, type RouteFields } from './routeSettings'
import { settings, compatibility, type Settings, type Connection, type Observation } from './library'
import { Problem, type Write } from './types'
export function seedLibrary(): Connection[] {
  return [
    {
      id: 'forge',
      name: 'Основной шлюз',
      model: 'forge-coder',
      format: 'openai-chat' as const,
      baseUrl: 'https://forge.example/v1',
      keyRef: 'env:FORGE_API_KEY',
      revision: 4,
      enabled: true,
    },
    {
      id: 'review',
      name: 'Ревью кода',
      model: 'review-pro',
      format: 'anthropic-messages' as const,
      baseUrl: 'https://review.example',
      keyRef: 'env:REVIEW_API_KEY',
      revision: 2,
      enabled: true,
    },
    {
      id: 'reserve',
      name: 'Резервный шлюз',
      model: 'atlas-mini',
      format: 'openai-responses' as const,
      baseUrl: 'https://reserve.example/v1',
      keyRef: 'env:RESERVE_API_KEY',
      revision: 1,
      enabled: false,
    },
  ].map((x) => ({ ...x, harnesses: compatibility[x.format] }))
}
export const observations: Observation[] = [
  {
    model: 'forge-coder',
    harness: 'opencode',
    origin: 'live',
    requests: 182,
    calls: 195,
    errors: 3,
    ttftP95Ms: 760,
    outputTokens: 85240,
    passed: 38,
    failed: 2,
  },
  {
    model: 'review-pro',
    harness: 'claude-code',
    origin: 'live',
    requests: 96,
    calls: 107,
    errors: 6,
    ttftP95Ms: 1250,
    outputTokens: 46100,
    passed: 21,
    failed: 3,
  },
  {
    model: 'review-pro',
    harness: 'deepseek',
    origin: 'live',
    requests: 14,
    calls: 15,
    errors: 1,
    ttftP95Ms: null,
    outputTokens: null,
    passed: 2,
    failed: 0,
  },
  {
    model: 'atlas-mini',
    harness: 'codex',
    origin: 'replay',
    requests: 33,
    calls: 39,
    errors: 2,
    ttftP95Ms: 932,
    outputTokens: 23500,
    passed: 7,
    failed: 1,
  },
  {
    model: 'review-pro',
    harness: 'opencode',
    origin: 'benchmark',
    requests: 60,
    calls: 62,
    errors: 2,
    ttftP95Ms: 820,
    outputTokens: 58330,
    passed: 18,
    failed: 2,
  },
]
export function seedChecks(connections: Connection[]): ModelEntry[] {
  const now = Date.now()
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString()
  return connections
    .filter((c) => c.enabled)
    .map((c) => ({
      connectionId: c.id,
      model: c.model,
      harnesses: c.harnesses,
      enabled: c.enabled,
      observedAt: c.id === 'forge' ? at(-1440) : at(-30),
      status: c.id === 'forge' ? 'stale' : 'listed',
      detail: c.id === 'forge' ? 'Нужна новая проверка.' : 'Модель найдена в каталоге.',
      inference:
        c.id === 'forge'
          ? [
              { harness: 'opencode', status: 'success', observedAt: at(-5), retryAfter: null },
              { harness: 'deepseek', status: 'unknown', observedAt: at(-8), retryAfter: null },
            ]
          : [{ harness: 'claude-code', status: 'error', observedAt: at(-2), retryAfter: at(28) }],
    }))
}

export function demoMatrix(items: Connection[], checks: ModelEntry[]) {
  return {
    items: items.map(({ id, model, enabled, harnesses }) => {
      const checked = checks.find((x) => x.connectionId === id)
      return {
        connectionId: id,
        model,
        enabled,
        harnesses,
        inference: checked?.inference,
        observedAt: checked?.observedAt ?? null,
        status: !enabled ? 'disabled' : (checked?.status ?? 'unknown'),
        detail:
          checked?.detail ??
          (enabled ? 'Каталог ещё не проверяли.' : 'Подключение выключено в библиотеке.'),
      }
    }),
  }
}
export function routeLibrary(
  items: Connection[],
  checks: ModelEntry[],
  id: string,
  action: string,
  write?: Write,
) {
  if (!write) return { items }
  const index = items.findIndex((item) => item.id === id)
  const old = items[index]
  const rev = write.method === 'DELETE' ? Number(write.revision) : (write.body as Settings).revision
  if (rev !== (old?.revision ?? 0)) throw new Problem('revision_conflict', 'Настройки изменились')
  function forget() {
    const i = checks.findIndex((x) => x.connectionId === id)
    if (i >= 0) checks.splice(i, 1)
  }
  if (write.method === 'PUT') {
    if (write.revision !== String(rev))
      throw new Problem('revision_conflict', 'Ревизия заголовка отличается от тела запроса')
    const config = settings(write.body as Settings)
    const next = { ...config, id, revision: rev + 1, harnesses: compatibility[config.format] }
    forget()
    if (old) items[index] = next
    else items.unshift(next)
    return next
  }
  if (!old) throw new Problem('not_found', 'Подключение не найдено')
  if (action === 'test') {
    const ok = old.keyRef !== 'env:RESERVE_API_KEY'
    const result = {
      ok,
      detail: ok
        ? 'Шлюз ответил. Модель найдена в каталоге.'
        : 'Переменная окружения не задана на сервере.',
      latencyMs: ok ? 143 : 0,
    }
    const inference = checks.find((x) => x.connectionId === id)?.inference
    forget()
    checks.push({
      connectionId: id,
      inference,
      model: old.model,
      harnesses: old.harnesses,
      enabled: old.enabled,
      status: ok ? 'listed' : 'unavailable',
      observedAt: new Date().toISOString(),
      detail: result.detail,
    })
    return result
  }
  if (write.method === 'DELETE') {
    forget()
    items.splice(index, 1)
    return
  }
  throw new Problem('invalid_request', 'Неизвестная операция')
}

export function operatorRoutes(items: Route[], library: Connection[], id: string, write?: Write) {
  if (!write) return { items }
  const i = items.findIndex((x) => x.id === id)
  const revision = items[i]?.revision ?? 0
  if (String(revision) !== write.revision) throw new Problem('revision_conflict', 'Маршрут изменился')
  if (write.method === 'DELETE' && revision) {
    items.splice(i, 1)
    return
  }
  if (write.method !== 'PUT') throw new Problem('invalid_request', 'Неизвестная операция')
  const fields = routeFields(write.body as RouteFields)
  const error = chainError(fields, library)
  if (error) throw new Problem('invalid_request', error)
  const next = { ...fields, id, revision: revision + 1 }
  if (i < 0) items.unshift(next)
  else items[i] = next
  return next
}
