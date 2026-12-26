import type { S } from './types'

export type RepositoryInput = S['RepositoryInput']
export type RepositoryProfile = S['RepositoryProfile']
export type Environment = S['RepositoryEnvironment']
export type RepositoryPage = S['RepositoryProfilePage']
export type Access = S['RepositoryAccess']

const text = (value: string) => typeof value === 'string' && !!value.trim()
const unique = (values: string[]) =>
  Array.isArray(values) && values.every(text) && new Set(values).size === values.length
const project = /^[a-z][a-z0-9_-]{0,40}$/
const source =
  /^https:\/\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$/
const alias = /^local:[a-z][a-z0-9_-]{0,40}$/
const relative = (path: string) => path.split('/').every((part) => part && part !== '.' && part !== '..')

const github = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}\.git$/
const validBranch = (name: string) =>
  text(name) &&
  relative(name) &&
  /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/.test(name) &&
  name !== 'HEAD' &&
  !/^refs\/|\.\.|\.$/.test(name) &&
  !name.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))

export function inputError(input: RepositoryInput, environments?: Environment[], accesses?: Access[]) {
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
  if (!validBranch(branch)) return 'Укажите имя исходной ветки Git, например release-1.0.0.'
  const { accessId, remoteBranch, revision } = input
  const access = accesses?.find((a) => a.id === accessId)
  if (
    accessId !== undefined &&
    (!text(accessId) ||
      !project.test(accessId) ||
      !github.test(repository) ||
      (accesses && access?.repository !== repository))
  )
    return 'Выберите разрешённый доступ GitHub для этого репозитория.'
  if (remoteBranch !== undefined) {
    if (!accessId || (accesses && !access?.canPublish))
      return 'Для публикации нужен доступ GitHub с правом записи.'
    if (
      !validBranch(remoteBranch) ||
      !/^forge\/[A-Za-z0-9_]/.test(remoteBranch) ||
      remoteBranch === branch
    )
      return 'Укажите отдельную ветку для публикации, например forge/my-project.'
  }
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))
    return 'Не удалось определить версию настроек. Загрузите профиль заново.'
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
      value.accessId !== expected.accessId ||
      value.remoteBranch !== expected.remoteBranch ||
      (value.revision ?? 1) !== (expected.revision ?? 0) + 1 ||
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
    (page.accesses !== undefined &&
      (!Array.isArray(page.accesses) ||
        !unique(page.accesses.map((a) => a?.id)) ||
        !page.accesses.every(
          (a) =>
            project.test(a.id) &&
            text(a.repository) &&
            github.test(a.repository) &&
            !a.repository.includes('..') &&
            typeof a.canPublish === 'boolean',
        ))) ||
    !Array.isArray(page.items) ||
    !unique(page.items.map((p) => p?.projectId))
  )
    throw new Error('Сервер вернул неверный список сред или репозиториев.')
  page.items.forEach((p) => profile(p))
  return page
}

// Only a confirmed GitHub pull request with a full commit in its receipt is navigable.
export function pullRequestUrl({ kind, status, evidence }: S['Receipt']) {
  if (kind !== 'pr' || status !== 'confirmed' || !evidence) return
  const match =
    /^(https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}\/pull\/[1-9]\d*) [a-f0-9]{40}$/.exec(
      evidence,
    )
  if (match && !match[1].includes('..') && !match[1].includes('/./')) return match[1]
}
