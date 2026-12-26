import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { GitBranch, GitFork, Plus } from 'lucide-react'
import { api } from './api'
import { Problem } from './types'
import { inputError, type Environment, type RepositoryInput, type RepositoryProfile } from './repository'
import { ErrorBox, Loading, Modal } from './ui'
import s from './style.module.css'
import r from './repository.module.css'

function explain(error: Error) {
  if (!(error instanceof Problem)) return error
  if (error.code === 'outcome_unknown') return error
  switch (error.status) {
    case 401:
      return new Error('Войдите в систему, чтобы открыть репозитории.')
    case 403:
      return new Error('Нет доступа к репозиторию или его настройкам.')
    case 409:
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
        <small>Исходный коммит</small>
        <div>
          <code>{value.commit}</code>
        </div>
      </div>
      <dl className={r.facts}>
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
  busy,
  error,
  submit,
}: {
  environments: Environment[]
  busy: boolean
  error: Error | null
  submit: (input: RepositoryInput) => void
}) {
  const [id, choose] = useState(environments[0]?.id)
  const env = environments.find((e) => e.id === id)
  const [issue, invalid] = useState<string>()
  if (!environments.length)
    return (
      <p className={s.notice}>
        Сервер не предоставил среды. Попросите оператора настроить профиль исполнения.
      </p>
    )
  const available = !!(env?.checks.length && env.routes.length)
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !available) return
    const data = new FormData(event.currentTarget)
    const field = (name: string) => String(data.get(name) ?? '').trim()
    const input = {
      projectId: field('projectId'),
      repository: field('repository'),
      branch: field('branch'),
      environment: id,
      check: field('check'),
      route: field('route'),
      paths: field('paths')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      timeoutSeconds: Number(field('timeoutSeconds')),
    }
    const message = inputError(input, environments)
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
        <p className={s.notice}>
          Привязка неизменяема. Для доставки будет использоваться ветка <code>work</code>.
        </p>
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
            HTTPS на разрешённом сервере без ключей и паролей или локальное имя, например local:demo.
          </small>
        </label>
        <div className={r.pair}>
          <label>
            Среда
            <select value={id} onChange={(e) => choose(e.target.value)}>
              {environments.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Тайм-аут, с
            <input type="number" name="timeoutSeconds" defaultValue={300} min={30} max={900} required />
          </label>
        </div>
        <div key={id} className={r.pair}>
          <label>
            Проверка приёмки
            <select name="check" disabled={!env?.checks.length}>
              {env?.checks.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label>
            Маршрут
            <select name="route" disabled={!env?.routes.length}>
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
        error && <ErrorBox error={explain(error)} />
      )}
      <button className={s.primary} disabled={busy || !available}>
        <GitFork />
        {busy ? 'Сверяем привязку…' : 'Подключить репозиторий'}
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
  const catalog = useQuery({
    queryKey: ['repository-profiles'],
    queryFn: api.listRepositoryProfiles,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const current = catalog.data?.items.find((p) => p.projectId === projectId)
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
    mutationFn: api.connectRepository,
    onSuccess: (value) => open.mutate(value.projectId),
  })
  const busy = save.isPending || open.isPending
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
            Привязка подтверждена
          </p>
          <Binding value={save.data} />
          {open.error ? (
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
      ) : !creating && current ? (
        <div className={r.stack}>
          <Binding value={current} />
          <button className={s.outline} onClick={() => create(true)}>
            <Plus />
            Подключить другой репозиторий
          </button>
        </div>
      ) : (
        <>
          {projectId && !creating && (
            <p>
              У проекта <strong>{projectId}</strong> нет привязки.
            </p>
          )}
          <RepositoryForm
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
