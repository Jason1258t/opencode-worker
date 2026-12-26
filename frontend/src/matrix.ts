import type { components } from './schema'
export const inferenceStates = {
  success: ['Успешно', 'green'],
  error: ['Ошибка', 'red'],
  unknown: ['Исход неизвестен', 'orange'],
} as const

type Inference = components['schemas']['InferenceObservation']
export type ModelEntry = components['schemas']['ModelMatrixItem']

export const inferenceReasons = {
  http_429: 'HTTP 429 · Запрос отклонён. Остаток квоты неизвестен.',
  deadline_exceeded: 'Истекло время ожидания вызова на шлюзе.',
  canceled: 'Ожидание вызова отменено.',
} satisfies Record<NonNullable<Inference['reason']>, string>

export const catalogStates = {
  listed: ['В каталоге', 'green'],
  unavailable: ['Недоступно', 'red'],
  unknown: ['Нет данных', 'muted'],
  stale: ['Данные устарели', 'orange'],
  disabled: ['Выключено', 'muted'],
} as const

function timestamp(value: string | null) {
  if (value === null) return true
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    return false
  // Date.parse normalizes impossible dates such as February 30.
  const day = value.slice(0, 10)
  return new Date(day).toISOString().startsWith(day)
}

const text = (value: string) => typeof value === 'string' && !!value.trim()
function validInference(calls: Inference[] | undefined) {
  return (
    calls === undefined ||
    (Array.isArray(calls) &&
      calls.every(
        (call) =>
          call &&
          text(call.harness) &&
          typeof call.status === 'string' &&
          Object.hasOwn(inferenceStates, call.status) &&
          (call.reason === undefined ||
            (typeof call.reason === 'string' &&
              Object.hasOwn(inferenceReasons, call.reason) &&
              call.status === (call.reason === 'http_429' ? 'error' : 'unknown'))) &&
          call.observedAt !== null &&
          timestamp(call.observedAt) &&
          timestamp(call.retryAfter),
      ))
  )
}

export function modelEntries(page: { items: ModelEntry[] }) {
  if (
    !Array.isArray(page?.items) ||
    !page.items.every(
      (item) =>
        item &&
        text(item.connectionId) &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(item.connectionId) &&
        text(item.model) &&
        /^[a-zA-Z0-9][a-zA-Z0-9_./:+@~-]{0,199}$/.test(item.model) &&
        Array.isArray(item.harnesses) &&
        item.harnesses.every(text) &&
        new Set(item.harnesses).size === item.harnesses.length &&
        typeof item.enabled === 'boolean' &&
        typeof item.status === 'string' &&
        Object.hasOwn(catalogStates, item.status) &&
        text(item.detail) &&
        Array.from(item.detail).length <= 256 &&
        timestamp(item.observedAt) &&
        validInference(item.inference),
    )
  )
    throw new Error('Некорректный ответ матрицы моделей. Проверьте формат данных на Backend.')
  return page.items
}

// This is presentation order only. Catalog results never establish inference success.
export function routeView(row: ModelEntry, cli: string, now: number) {
  const latest = new Map<string, Inference>()
  for (const call of row.inference ?? []) {
    if (cli && call.harness !== cli) continue
    const previous = latest.get(call.harness)
    if (!previous || Date.parse(call.observedAt) > Date.parse(previous.observedAt))
      latest.set(call.harness, call)
  }
  const calls = Array.from(latest.values(), (call) => ({
    ...call,
    excluded: call.retryAfter !== null && Date.parse(call.retryAfter) > now,
  }))
  const compatible = row.harnesses.filter((h) => !cli || h === cli)
  const enabled = row.enabled && row.status !== 'disabled' && compatible.length > 0
  const successes = calls.filter(
    (call) => compatible.includes(call.harness) && !call.excluded && call.status === 'success',
  )
  const excluded = calls.some((call) => call.excluded)
  const blocked = compatible.every((h) => calls.some((call) => call.harness === h && call.excluded))
  const successful = enabled && successes.length > 0
  return {
    row,
    calls,
    successful,
    excluded,
    priority: !enabled ? 3 : blocked ? 2 : successful ? 0 : 1,
    lastSuccess: successful ? Math.max(...successes.map((call) => Date.parse(call.observedAt))) : 0,
  }
}
