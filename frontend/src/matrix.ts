import type { components } from './schema'
export type ModelEntry = components['schemas']['ModelMatrixItem']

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
export function modelEntries(page: components['schemas']['ModelMatrix']) {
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
        timestamp(item.observedAt),
    )
  )
    throw new Error('Некорректный ответ матрицы моделей. Проверьте формат данных на Backend.')
  return page.items
}
