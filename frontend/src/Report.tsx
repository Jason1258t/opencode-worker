import { useMutation, useQuery } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { api } from './api'
import { pullRequestUrl } from './repository'
import type { Attempt, S, Task } from './types'
import { Badge, ErrorBox, Loading, phases } from './ui'
import s from './style.module.css'

function Artifact({ file, w }: { file: S['Artifact']; w: string }) {
  const download = useMutation({
    mutationFn: async () => {
      const blob = await api.artifact(w, file.artifactId)
      const sha = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
        (b) => b.toString(16).padStart(2, '0'),
      ).join('')
      if (sha !== file.sha256 || blob.size !== file.sizeBytes)
        throw new Error('Файл не совпадает с отчётом')
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = file.name
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 10000)
    },
  })
  return (
    <div>
      <button disabled={!file.available || download.isPending} onClick={() => download.mutate()}>
        <Download />
        {file.name} · {file.sizeBytes} Б {!file.available && ' · Недоступен'}
      </button>
      <small>SHA-256 · {file.sha256}</small>
      {download.error && <ErrorBox error={download.error} />}
    </div>
  )
}

const actions = {
  branch: 'Ветка',
  pr: 'Pull request',
  merge: 'Слияние',
  release: 'Релиз',
  deploy: 'Деплой',
  terminal: 'Закрытие задачи',
  other: 'Другое',
}

function Receipt({ item }: { item: S['Receipt'] }) {
  const { operationId, kind, status, evidence } = item
  const pr = pullRequestUrl(item)
  return (
    <div>
      <div className={s.between}>
        <strong>{actions[kind]}</strong>
        <span data-color={status === 'confirmed' ? 'green' : status === 'failed' ? 'red' : 'orange'}>
          {
            {
              confirmed: 'Подтверждено',
              failed: 'Ошибка',
              unknown: 'Не подтверждено · исход неизвестен',
              pending: 'Ожидание',
            }[status]
          }
        </span>
      </div>
      <code>{operationId}</code>
      {evidence && <small>{evidence}</small>}
      {pr && (
        <a href={pr} data-color="iris" target="_blank" rel="noopener noreferrer">
          Открыть PR на GitHub
        </a>
      )}
    </div>
  )
}

export function Report({ a, task }: { a: Attempt; task: Task }) {
  const {
    data: r,
    error,
    refetch,
  } = useQuery({
    queryKey: ['report', a.workerId, a.reportId, a.attemptId],
    queryFn: () => api.report(a.workerId, a.reportId!),
    enabled: !!a.reportId,
  })
  if (!a.reportId) return <p className={s.empty}>Для этой попытки пока нет отчёта.</p>
  if (error) return <ErrorBox error={error} retry={refetch} />
  if (!r) return <Loading />
  if (r.attemptId !== a.attemptId || r.reportId !== a.reportId)
    return <ErrorBox error={new Error('Отчёт не совпадает с выбранной попыткой')} />

  const external = r.receipts.filter((x) => x.kind !== 'other' && x.kind !== 'terminal')
  const terminal = r.receipts.filter((x) => x.kind === 'terminal')
  const other = r.receipts.filter((x) => x.kind === 'other')
  const receipt = (item: S['Receipt']) => <Receipt key={item.operationId} item={item} />
  return (
    <div className={s.content}>
      <div>
        <div className={s.between}>
          <strong>Попытка {a.attemptId}</strong>
          <span>{phases[a.status]}</span>
        </div>
        <code>
          {a.status === 'delivering' ? 'Предварительный отчёт' : 'Отчёт'} · {r.reportId}
        </code>
      </div>
      <section className={s.reportGroup} aria-label="Проверка пакета">
        <div className={s.between}>
          <h2>Проверка пакета</h2>
          <strong
            data-color={
              r.verification === 'passed' ? 'green' : r.verification === 'failed' ? 'red' : 'orange'
            }
          >
            {
              {
                passed: 'Пройдена',
                failed: 'Ошибка',
                unknown: 'Неизвестно',
                pending: 'Ожидание',
                blocked: 'Заблокирована',
              }[r.verification]
            }
          </strong>
        </div>
        <p>{r.summary}</p>
        <code>Пакет · {r.packageId ?? 'не указан'}</code>
      </section>
      <section className={s.reportGroup} aria-label="Внешние действия">
        <h2>Внешние действия</h2>
        {external.length ? (
          external.map(receipt)
        ) : (
          <p data-color="muted">Нет внешних квитанций. Доставка не подтверждена.</p>
        )}
      </section>
      <section className={s.reportGroup} aria-label="Состояние задачи">
        <div className={s.between}>
          <h2>Состояние задачи</h2>
          <Badge status={task.status} />
        </div>
        <small>
          TaskService · Ревизия {task.revision} · Поколение {task.generation}
        </small>
        {task.generation !== a.generation && <p>Выбрана попытка другого поколения ({a.generation}).</p>}
        {terminal.length ? (
          terminal.map(receipt)
        ) : (
          <p data-color="muted">Нет квитанции о закрытии задачи.</p>
        )}
      </section>
      {other.length > 0 && (
        <section className={s.reportGroup} aria-label="Прочие квитанции">
          <h2>Прочие квитанции</h2>
          {other.map(receipt)}
        </section>
      )}
      <section className={s.reportGroup} aria-label="Файлы">
        <h2>Файлы</h2>
        {r.artifacts.map((f) => (
          <Artifact key={f.artifactId} file={f} w={a.workerId} />
        ))}
        {!r.artifacts.length && 'Файлов нет'}
      </section>
    </div>
  )
}
