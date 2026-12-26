import { useEffect, useRef, type ReactNode } from 'react'
import {
  AlertCircle,
  ChevronDown,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDotDashed,
  CirclePause,
  CircleX,
  Clock3,
  Eye,
  LockKeyhole,
  RefreshCw,
  X,
} from 'lucide-react'
import { Problem, type Task, type Worker } from './types'
import type { Link } from './stream'
import s from './style.module.css'
export const states = {
  running: ['В работе', CircleDotDashed, 'iris'],
  queued: ['В очереди', Clock3, 'blue'],
  pending: ['К выполнению', CircleDashed, 'muted'],
  blocked: ['Заблокировано', LockKeyhole, 'orange'],
  review: ['На проверке', Eye, 'orange'],
  failed: ['Ошибка', CircleX, 'red'],
  done: ['Готово', CircleCheck, 'green'],
  cancelled: ['Отменено', CirclePause, 'muted'],
  unknown: ['Неизвестно', Circle, 'muted'],
} as const
export const phases = {
  running: 'В работе',
  preparing: 'Подготовка',
  waiting: 'Ожидание',
  verifying: 'Проверка',
  delivering: 'Доставка',
  completed: 'Завершена',
  cancelled: 'Отменена',
  failed: 'Ошибка',
  unknown: 'Неизвестно',
}
export const active = (status: string) =>
  ['preparing', 'running', 'verifying', 'waiting', 'delivering'].includes(status)
export function Badge({ status }: { status: Task['status'] }) {
  const [title, Icon, color] = states[status]
  return (
    <span className={s.badge} data-color={color}>
      <Icon size={14} />
      {title}
    </span>
  )
}
export function Spirit({ id, size = 26 }: { id: string; size?: number }) {
  const hue = id === 'w1' ? 0 : id === 'w2' ? 162 : id === 'w3' ? 220 : 90
  return (
    <img
      alt=""
      width={size}
      height={size}
      src="/spirit.svg"
      style={{ filter: 'hue-rotate(' + hue + 'deg)' }}
    />
  )
}
export function Online({ w }: { w: Worker }) {
  return (
    <span
      className={s.flex}
      data-color={!w.controlOnline ? 'red' : w.paused || !w.eventsOnline ? 'orange' : 'green'}
    >
      <i className={s.dot} />
      {!w.controlOnline
        ? 'Нет управления'
        : w.paused
          ? 'На паузе'
          : !w.eventsOnline
            ? 'Нет событий'
            : 'В сети'}
    </span>
  )
}
export const clock = (date: string) => new Date(date).toLocaleTimeString('ru-RU')
export function ErrorBox({ error, retry }: { error: Error; retry?: () => void }) {
  const code = error instanceof Problem ? error.code : ''
  const messages: Record<string, string> = {
    forbidden: 'Нет доступа',
    unauthenticated: 'Требуется вход',
    revision_conflict: 'Карточка изменилась',
    invalid_request: 'Проверьте данные запроса',
    invalid_dependency: 'Проверьте зависимости задачи',
    idempotency_conflict: 'Ключ использован для другой записи',
    state_conflict: 'Действие недоступно в текущем состоянии',
    stale_epoch: 'Исполнитель перезапущен, обновите состояние',
    not_found: 'Данные пока недоступны',
    unavailable: 'Служба временно недоступна',
    cursor_expired: 'Срок снимка истёк',
  }
  const msg =
    code === 'forbidden' || code === 'unauthenticated' || error.message === code
      ? (messages[code] ?? error.message)
      : error.message
  return (
    <div className={s.error} role="alert">
      <AlertCircle size={16} />
      {msg}
      {retry && (
        <button onClick={retry}>
          <RefreshCw />
          Повторить
        </button>
      )}
    </div>
  )
}
export function Loading() {
  return (
    <p role="status" className={s.empty}>
      Загрузка…
    </p>
  )
}
export function Connection({
  link,
  label,
}: {
  link: { status: Link; retry: () => void }
  label: string
}) {
  const bad = ['Нет связи', 'Нет доступа'].includes(link.status)
  return (
    <span
      className={s.flex}
      data-color={bad ? 'red' : link.status === 'На связи' ? 'green' : 'muted'}
      title={label + ' · ' + link.status}
    >
      <i className={s.dot} />
      {link.status}
      {bad && (
        <button type="button" aria-label={'Повторить · ' + label} onClick={link.retry}>
          <RefreshCw />
        </button>
      )}
    </span>
  )
}
export function Select({
  children,
  label,
  value,
  onChange,
  content,
}: {
  children: ReactNode
  label: string
  value: string
  onChange: (value: string) => void
  content: ReactNode
}) {
  return (
    <label className={s.select}>
      {content}
      <ChevronDown size={14} />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {children}
      </select>
    </label>
  )
}
export function Modal({
  title,
  children,
  close,
}: {
  title: string
  children: ReactNode
  close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
    >
      <div className={s.between}>
        <h2>{title}</h2>
        <button aria-label="Закрыть" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}
