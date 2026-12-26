import type { S } from './types'

// Use generated types as soon as the shared panel schema includes these operations.
export type RepositoryInput = S extends { RepositoryInput: infer Input }
  ? Input
  : {
      projectId: string
      repository: string
      branch: string
      environment: string
      check: string
      route: string
      paths: string[]
      timeoutSeconds: number
    }
export type RepositoryProfile = S extends { RepositoryProfile: infer Profile }
  ? Profile
  : RepositoryInput & {
      state: 'ready'
      commit: string
      deliveryBranch: 'work'
    }
export type Environment = { id: string; name: string; checks: string[]; routes: string[] }
export type RepositoryPage = { environments: Environment[]; items: RepositoryProfile[] }

const text = (value: string) => typeof value === 'string' && !!value.trim()
const unique = (values: string[]) =>
  Array.isArray(values) && values.every(text) && new Set(values).size === values.length
const project = /^[a-z][a-z0-9_-]{0,40}$/
const source =
  /^https:\/\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/
const alias = /^local:[a-z][a-z0-9_-]{0,40}$/
const relative = (path: string) => path.split('/').every((part) => part && part !== '.' && part !== '..')

export function inputError(input: RepositoryInput, environments?: Environment[]) {
  const { projectId, repository, branch, environment, check, route, paths, timeoutSeconds } = input
  if (!text(projectId) || !project.test(projectId))
    return 'ID проекта должен начинаться со строчной латинской буквы. Допустимы строчные буквы, цифры, дефис и подчёркивание, всего до 41 символа.'
  if (
    !text(repository) ||
    !(
      alias.test(repository) ||
      (repository.length <= 512 && source.test(repository) && !repository.includes('..'))
    )
  )
    return 'Укажите HTTPS-адрес репозитория без логина, пароля и параметров или локальное имя вида local:demo.'
  if (
    !text(branch) ||
    !relative(branch) ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/.test(branch) ||
    branch === 'HEAD' ||
    /^-|^refs\/|^@$|\.\.|@\{|[\s~^:?*\[\\\x00-\x1f\x7f]|\.$/.test(branch) ||
    branch.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))
  )
    return 'Укажите имя исходной ветки Git, например release-1.0.0.'
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 900)
    return 'Укажите целое число секунд от 30 до 900.'
  const selected = environments?.find((e) => e.id === environment)
  if (
    ![environment, check, route].every(text) ||
    (environments && !(selected?.checks.includes(check) && selected.routes.includes(route)))
  )
    return 'Выберите доступную среду, проверку и маршрут из списка сервера.'
  if (
    !unique(paths) ||
    !paths.length ||
    paths.length > 64 ||
    paths.some(
      (p) =>
        !relative(p) ||
        p.trim() !== p ||
        p.length > 300 ||
        /[{}:]/.test(p) ||
        p.split('/').some((part) => part.toLowerCase() === '.git') ||
        /[\\*?\[\]\x00-\x1f\x7f]|^[A-Za-z]:/.test(p),
    )
  )
    return 'Укажите от 1 до 64 разных файлов относительно корня репозитория, без масок и переходов по «..».'
  if (check === 'python-unittest' && paths.some((p) => !/(^|\/)test_[^/]*\.py$/.test(p)))
    return 'Для python-unittest укажите файлы test_*.py.'
  if (check === 'python-syntax' && paths.some((p) => !p.endsWith('.py')))
    return 'Для проверки синтаксиса укажите файлы .py.'
  if (check === 'json' && paths.some((p) => !p.endsWith('.json')))
    return 'Для проверки JSON укажите файлы .json.'
}

export function profile(value: RepositoryProfile, expected?: RepositoryInput) {
  if (
    !value ||
    inputError(value) ||
    value.state !== 'ready' ||
    value.deliveryBranch !== 'work' ||
    typeof value.commit !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(value.commit)
  )
    throw new Error('Сервер вернул неполную или неверную привязку репозитория.')
  if (
    expected &&
    (value.projectId !== expected.projectId ||
      value.repository !== expected.repository ||
      value.branch !== expected.branch ||
      value.environment !== expected.environment ||
      value.check !== expected.check ||
      value.route !== expected.route ||
      value.timeoutSeconds !== expected.timeoutSeconds ||
      value.paths.length !== expected.paths.length ||
      !expected.paths.every((p) => value.paths.includes(p)))
  )
    throw new Error('Сохранённая привязка отличается от запроса.')
  return value
}

export function repositoryPage(page: RepositoryPage) {
  if (
    !Array.isArray(page?.environments) ||
    !unique(page.environments.map((e) => e?.id)) ||
    !page.environments.every((e) => text(e.name) && unique(e.checks) && unique(e.routes)) ||
    !Array.isArray(page.items) ||
    !unique(page.items.map((p) => p?.projectId))
  )
    throw new Error('Сервер вернул неверный список сред или репозиториев.')
  page.items.forEach((p) => profile(p))
  return page
}
