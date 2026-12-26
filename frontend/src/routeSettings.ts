import { harnessName, harnessNames, type Connection } from './library'
import type { components } from './schema'
export type RouteFields = components['schemas']['RouteFields']
export type Route = components['schemas']['Route']

export const routeId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
export const limits = { connections: 16, calls: 10000, seconds: 86400 }
export const validLimit = (n: number, max: number) => Number.isInteger(n) && n >= 1 && n <= max

// The library advertises compatibility for each saved connection. Enabled is
// independent: the gateway checks eligibility again when resolving a launch.
export function chainError(fields: RouteFields, library: Connection[]) {
  const { connections, harness, fallbackOnLimit } = fields
  const targets = connections.map((id) => library.find((c) => c.id === id))
  for (const [i, target] of targets.entries()) {
    if (!target) return 'Нет подключения ' + connections[i] + '. Уберите его из цепочки.'
    if (!target.harnesses.includes(harness))
      return target.name + ' не поддерживает ' + harnessName(harness) + '.'
  }
  if (fallbackOnLimit && (targets.length < 2 || targets.some((c) => c?.format !== targets[0]?.format)))
    return 'Для резерва нужны хотя бы два подключения одного формата.'
}

export function routeFields(value: RouteFields): RouteFields {
  const { harness, connections, fallbackOnLimit, maxCalls, timeoutSeconds } = value
  if (
    typeof harness !== 'string' ||
    !Object.hasOwn(harnessNames, harness) ||
    !Array.isArray(connections) ||
    !validLimit(connections.length, limits.connections) ||
    !connections.every((id) => typeof id === 'string' && routeId.test(id)) ||
    new Set(connections).size !== connections.length ||
    typeof fallbackOnLimit !== 'boolean' ||
    (fallbackOnLimit && connections.length < 2) ||
    !validLimit(maxCalls, limits.calls) ||
    !validLimit(timeoutSeconds, limits.seconds)
  )
    throw new Error('Проверьте исполнителя, цепочку подключений и лимиты маршрута.')
  return { harness, connections, fallbackOnLimit, maxCalls, timeoutSeconds }
}

export function route(value: Route): Route {
  if (
    typeof value?.id !== 'string' ||
    !routeId.test(value.id) ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  )
    throw new Error('Некорректный ответ библиотеки маршрутов')
  return { id: value.id, revision: value.revision, ...routeFields(value) }
}

export function routePage(page: components['schemas']['RoutePage']) {
  if (!Array.isArray(page?.items) || new Set(page.items.map((v) => v?.id)).size !== page.items.length)
    throw new Error('Некорректный список маршрутов')
  return page.items.map(route)
}
