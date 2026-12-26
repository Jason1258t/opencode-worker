// The snapshot is owned by Backend. Keep the four collections together across refreshes.
export interface Operations {
  generatedAt: string
  projectId: string
  orders: { id: string; kind: string; state: string; target: string; deadline: string }[]
  modules: { id: string; version: string; state: string }[]
  routes: { id: string; harness: string; connections: string[]; fallbackOnLimit: boolean }[]
  policies: { kind: string; targets: string[] }[]
}

function timestamp(value: unknown) {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}
const text = (value: unknown) => typeof value === 'string'
const strings = (value: unknown) => Array.isArray(value) && value.every(text)
function collection<T>(value: T[], check: (row: T) => boolean) {
  return Array.isArray(value) && value.every((row) => row != null && check(row))
}
export function operationsSnapshot(data: Operations): Operations {
  if (
    !timestamp(data?.generatedAt) ||
    !text(data.projectId) ||
    !collection(
      data.orders,
      (o) => [o.id, o.kind, o.state, o.target].every(text) && timestamp(o.deadline),
    ) ||
    !collection(data.modules, (m) => [m.id, m.version, m.state].every(text)) ||
    !collection(
      data.routes,
      (r) =>
        text(r.id) &&
        text(r.harness) &&
        strings(r.connections) &&
        typeof r.fallbackOnLimit === 'boolean',
    ) ||
    !collection(data.policies, (p) => text(p.kind) && strings(p.targets))
  )
    throw new Error('Некорректная сводка офиса. Проверьте формат ответа сервера.')
  return data
}
export function overdue(order: Operations['orders'][number], generatedAt: string) {
  return (
    ['issued', 'running'].includes(order.state) && Date.parse(order.deadline) < Date.parse(generatedAt)
  )
}
