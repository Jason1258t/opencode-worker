import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { GitBranch, GitFork, Plus, Settings2 } from 'lucide-react'
import { api } from './api'
import { Problem } from './types'
import {
  inputError,
  type Access,
  type Environment,
  type RepositoryInput,
  type RepositoryProfile,
} from './repository'
import { ErrorBox, Loading, Modal } from './ui'
import s from './style.module.css'
import r from './repository.module.css'

function explain(error: Error, editing = false) {
  if (!(error instanceof Problem)) return error
  if (error.code === 'outcome_unknown') return error
  switch (error.status) {
    case 401:
      return new Error('Войдите в систему, чтобы открыть репозитории.')
    case 403:
      return new Error('Нет доступа к репозиторию или его настройкам.')
    case 412:
      return new Error('Версия настроек изменилась. Сверьте профиль перед сохранением.')
    case 409:
      if (editing)
        return new Error(
          'Профиль занят или версия настроек изменилась. Проверьте текущие задачи и профиль.',
        )
      return new Error('Привязка уже существует с другими параметрами. Выберите другой ID проекта.')
    case 503:
      return new Error('Модуль репозиториев отключён или временно недоступен.')
    case 400:
    case 422:
      return new Error(
        'Сервер отклонил параметры. Проверьте адрес, исходную ветку, файлы и настройки среды.',
      )
    default:
      return new Error('Не удалось получить данные репозитория. Проверьте связь с сервером.')
  }
}

function Binding({ value }: { value: RepositoryProfile }) {
  return (
    <section className={r.stack}>
      <h3 className={s.flex}>
        <GitFork data-color="iris" />
        {value.projectId}
      </h3>
      <p>{value.repository}</p>
      <div className={s.notice}>
        <div className={s.flex}>
          <GitBranch /> {value.branch} → {value.deliveryBranch}
        </div>
        {value.remoteBranch && (
          <p>
            Публикация в <code>{value.remoteBranch}</code> · PR в <code>{value.branch}</code>
          </p>
        )}
        <small>Исходный коммит</small>
        <div>
          <code>{value.commit}</code>
        </div>
      </div>
      <dl className={r.facts}>
        <dt>Версия настроек</dt>
        <dd>{value.revision ?? 1}</dd>
        {value.accessId && (
          <>
            <dt>Доступ GitHub</dt>
            <dd>{value.accessId}</dd>
          </>
        )}
        <dt>Среда</dt>
        <dd>{value.environment}</dd>
        <dt>Приёмка</dt>
        <dd>{value.check}</dd>
        <dt>Маршрут</dt>
        <dd>{value.route}</dd>
        <dt>Тайм-аут</dt>
        <dd>{value.timeoutSeconds} с</dd>
        <dt>Файлы</dt>
        <dd>
          {value.paths.map((p) => (
            <div key={p}>
              <code>{p}</code>
            </div>
          ))}
        </dd>
      </dl>
    </section>
  )
}

function RepositoryForm({
  environments,
  accesses = [],
  initial,
  reload,
  busy,
  error,
  submit,
}: {
  environments: Environment[]
  accesses?: Access[]
  initial?: RepositoryProfile
  reload: () => void
  busy: boolean
  error: Error | null
  submit: (input: RepositoryInput) => void
}) {
  const [id, choose] = useState(initial?.environment ?? environments[0]?.id)
  const [accessId, setAccess] = useState(initial?.accessId ?? '')
  const access = accesses.find((a) => a.id === accessId)
  const [publish, setPublish] = useState(false)
  const conflict = initial && error instanceof Problem && [409, 412].includes(error.status ?? 0)
  const env = environments.find((e) => e.id === id)
  const [issue, invalid] = useState<string>()
  if (!environments.length)
    return (
      <p className={s.notice}>
        Сервер не предоставил среды. Попросите оператора настроить профиль исполнения.
      </p>
    )
  const available = !!(env?.checks.length && env.routes.length)
  const previous = initial?.environment === id ? initial : undefined
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !available || conflict) return
    const data = new FormData(event.currentTarget)
    const field = (name: string) => String(data.get(name) ?? '').trim()
    const remoteBranch = initial ? initial.remoteBranch : publish ? field('remoteBranch') : undefined
    const input: RepositoryInput = {
      ...(initial && { revision: initial.revision ?? 1 }),
      ...(accessId && { accessId }),
      ...(remoteBranch !== undefined && { remoteBranch }),
      projectId: initial?.projectId ?? field('projectId'),
      repository: initial?.repository ?? access?.repository ?? field('repository'),
      branch: initial?.branch ?? field('branch'),
      environment: id,
      check: field('check'),
      route: field('route'),
      paths: field('paths')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      timeoutSeconds: Number(field('timeoutSeconds')),
    }
    const message = inputError(input, environments, accesses)
    invalid(message)
    if (!message) submit(input)
  }
  return (
    <form
      className={s.form}
      onSubmit={save}
      onChange={() => invalid(undefined)}
      noValidate
      autoComplete="off"
    >
      <fieldset disabled={busy}>
        {initial ? (
          <section className={s.notice}>
            <strong>
              {initial.projectId} · Версия настроек {initial.revision ?? 1}
            </strong>
            <p>{initial.repository}</p>
            <p>
              {initial.branch} → work{initial.remoteBranch && ' → ' + initial.remoteBranch + ' · PR'}
            </p>
            <small>Репозиторий, доступ и ветки сохранятся.</small>
          </section>
        ) : (
          <>
            <div className={r.pair}>
              <label>
                ID проекта
                <input name="projectId" placeholder="my-project" required />
              </label>
              <label>
                Исходная ветка
                <input name="branch" placeholder="release-1.0.0" required />
              </label>
            </div>
            <details className={r.guide}>
              <summary>Как подключить приватный репозиторий</summary>
              <p>
                <a
                  href="https://github.com/settings/apps/new?public=false&request_oauth_on_install=false&webhook_active=false&contents=write&pull_requests=write"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Создать GitHub App
                </a>{' '}
                для личного аккаунта. Укажите имя и домашнюю страницу, затем установите приложение
                только на нужные репозитории. Для доставки нужны права записи Contents и Pull requests.
                Для чтения достаточно Contents с правом чтения.
              </p>
              <p>
                Администратор указывает Client ID, ID установки, ID репозитория и путь к ключу в github.json на
                сервере. Можно также использовать fine-grained token. Не вставляйте секреты в адрес
                или описание задачи. После настройки откройте эту форму заново и выберите доступ.
              </p>
            </details>
            {accesses.length > 0 && (
              <label className={r.source}>
                Доступ GitHub
                <select
                  value={accessId}
                  onChange={(e) => {
                    setAccess(e.target.value)
                    setPublish(false)
                  }}
                >
                  <option value="">Без ключа · HTTPS или локальное имя</option>
                  {accesses.map((a) => (
                    <option value={a.id} key={a.id}>
                      {a.id} · {a.repository.slice('https://github.com/'.length, -4)} ·{' '}
                      {a.canPublish ? 'запись' : 'чтение'}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {access ? (
              <p className={s.notice}>{access.repository}</p>
            ) : (
              <label>
                Репозиторий
                <input
                  name="repository"
                  placeholder="https://github.com/owner/repo.git"
                  required
                  spellCheck={false}
                  aria-describedby="repo-hint"
                />
                <small id="repo-hint">
                  HTTPS на разрешённом сервере без ключей и паролей или локальное имя, например
                  local:demo.
                </small>
              </label>
            )}
            {access?.canPublish ? (
              <>
                <div className={r.pair}>
                  <label>
                    Доставка
                    <select
                      value={publish ? 'remote' : 'local'}
                      onChange={(e) => setPublish(e.target.value === 'remote')}
                    >
                      <option value="local">Только в work</option>
                      <option value="remote">Ветка GitHub и PR</option>
                    </select>
                  </label>
                  {publish && (
                    <label>
                      Удалённая ветка
                      <input
                        name="remoteBranch"
                        placeholder="forge/my-project"
                        required
                        spellCheck={false}
                      />
                    </label>
                  )}
                </div>
                {publish && (
                  <small>
                    После приёмки Worker обновит ветку GitHub и откроет PR в исходную ветку. Следующие
                    задачи попадут в тот же PR.
                  </small>
                )}
              </>
            ) : (
              <small>Результаты останутся в локальной ветке work.</small>
            )}
          </>
        )}
        <div className={r.pair}>
          <label>
            Среда
            <select value={id} onChange={(e) => choose(e.target.value)}>
              {!env && (
                <option value={id} disabled>
                  Среда недоступна
                </option>
              )}
              {environments.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Тайм-аут, с
            <input
              type="number"
              name="timeoutSeconds"
              defaultValue={initial?.timeoutSeconds ?? 300}
              min={30}
              max={900}
              required
            />
          </label>
        </div>
        <div key={id} className={r.pair}>
          <label>
            Проверка приёмки
            <select name="check" defaultValue={previous?.check} disabled={!env?.checks.length}>
              {previous && !env?.checks.includes(previous.check) && (
                <option value={previous.check} disabled>
                  Проверка недоступна · {previous.check}
                </option>
              )}
              {env?.checks.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label>
            Маршрут
            <select name="route" defaultValue={previous?.route} disabled={!env?.routes.length}>
              {previous && !env?.routes.includes(previous.route) && (
                <option value={previous.route} disabled>
                  Маршрут недоступен · {previous.route}
                </option>
              )}
              {env?.routes.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        </div>
        {!available && (
          <p role="alert" data-color="orange">
            Для этой среды не хватает проверок или маршрутов. Выберите другую среду.
          </p>
        )}
        <label>
          Разрешённые файлы
          <textarea
            name="paths"
            defaultValue={initial?.paths.join('\n')}
            rows={3}
            placeholder={'tests/test_example.py'}
            required
            spellCheck={false}
            aria-describedby="paths-hint"
          />
          <small id="paths-hint">
            От 1 до 64 точных путей от корня репозитория, по одному на строку. Изменения в других файлах
            будут отклонены.
          </small>
        </label>
      </fieldset>
      {issue ? (
        <p className={s.error} role="alert">
          {issue}
        </p>
      ) : (
        error && <ErrorBox error={explain(error, !!initial)} />
      )}
      {conflict && (
        <button className={s.outline} type="button" disabled={busy} onClick={reload}>
          Отменить правки и перечитать профиль
        </button>
      )}
      <button className={s.primary} disabled={busy || !available || !!conflict}>
        <GitFork />
        {busy ? 'Сверяем настройки…' : initial ? 'Сохранить настройки' : 'Подключить репозиторий'}
      </button>
    </form>
  )
}

export function Repositories({
  projectId,
  close,
  select,
}: {
  projectId: string
  close: () => void
  select: (id: string) => void
}) {
  const client = useQueryClient()
  const [creating, create] = useState(false)
  const [editing, edit] = useState<RepositoryProfile>()
  const catalog = useQuery({
    queryKey: ['repository-profiles'],
    queryFn: api.listRepositoryProfiles,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const current = catalog.data?.items.find((p) => p.projectId === projectId)
  const cannotPublish = current?.remoteBranch && !catalog.data?.accesses?.some(
    (a) => a.id === current.accessId && a.repository === current.repository && a.canPublish,
  )
  const open = useMutation({
    mutationFn: async (id: string) => {
      const projects = await api.projects()
      if (!projects.items.some((p) => p.projectId === id))
        throw new Error('Проект пока не появился в списке задач.')
      await client.cancelQueries({ queryKey: ['projects'] })
      client.setQueryData(['projects'], projects)
      return id
    },
    onSuccess: select,
  })
  const save = useMutation({
    mutationFn: (body: RepositoryInput) => api.connectRepository(body, editing?.commit),
    onSuccess: (value) => {
      if (!editing) open.mutate(value.projectId)
    },
  })
  const busy = save.isPending || open.isPending || (!!editing && catalog.isFetching)
  return (
    <Modal
      title="Репозитории проектов"
      close={() => {
        if (!busy) close()
      }}
    >
      {save.data ? (
        <div className={r.stack}>
          <p role="status" data-color="green">
            {editing ? 'Настройки сохранены' : 'Привязка подтверждена'}
          </p>
          <Binding value={save.data} />
          {editing ? (
            <button className={s.primary} onClick={close}>
              Готово
            </button>
          ) : open.error ? (
            <ErrorBox
              error={new Error('Не удалось открыть проект. Обновите список проектов.')}
              retry={() => open.mutate(save.data.projectId)}
            />
          ) : (
            <p>Обновляем список проектов…</p>
          )}
        </div>
      ) : catalog.error ? (
        <ErrorBox error={explain(catalog.error)} retry={catalog.refetch} />
      ) : !catalog.data ? (
        <Loading />
      ) : !creating && !editing && current ? (
        <div className={r.stack}>
          <Binding value={current} />
          {cannotPublish && (
            <p role="alert" data-color="orange">
              Публикация отключена. Для новых задач восстановите право записи в настройках доступа GitHub.
            </p>
          )}
          <button className={s.primary} disabled={!!cannotPublish} onClick={() => edit(current)}>
            <Settings2 /> Изменить настройки
          </button>
          <button className={s.outline} onClick={() => create(true)}>
            <Plus />
            Подключить другой репозиторий
          </button>
        </div>
      ) : (
        <>
          {projectId && !creating && !editing && (
            <p>
              У проекта <strong>{projectId}</strong> нет привязки.
            </p>
          )}
          <RepositoryForm
            initial={editing}
            reload={async () => {
              await catalog.refetch()
              save.reset()
              edit(undefined)
            }}
            accesses={catalog.data.accesses}
            environments={catalog.data.environments}
            busy={busy}
            submit={save.mutate}
            error={save.error}
          />
        </>
      )}
    </Modal>
  )
}
