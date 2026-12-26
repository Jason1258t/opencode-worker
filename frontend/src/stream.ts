import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { connect, policy } from './api'
import type { Frame, Line, S, Scope } from './types'

export function merge(session: S['Session'], line: Line): S['Session'] {
  const lines = session.lines.slice()
  const i = lines.findIndex((x) => x.eventId === line.eventId)
  if (i >= 0) {
    if (BigInt(line.revision) <= BigInt(lines[i].revision)) return session
    lines[i] = { ...line, position: lines[i].position }
  } else {
    const tail = lines.at(-1)
    if (tail && BigInt(line.position) <= BigInt(tail.position)) {
      if (session.truncated && BigInt(line.position) < BigInt(lines[0].position)) return session
      throw new Error('Нарушен порядок')
    }
    lines.push(line)
  }
  return { ...session, lines: lines.slice(-1000), truncated: session.truncated || lines.length > 1000 }
}
export function normalize(s: S['Session']) {
  return s.lines.reduce(merge, { ...s, lines: [] })
}
export function tokens(lines: Line[], field: 'inputTokens' | 'outputTokens') {
  const values = lines.map((l) => l[field]).filter((n) => n != null)
  return values.length ? values.reduce((sum, n) => sum + BigInt(n), 0n).toLocaleString('ru-RU') : '—'
}
function equal(a: Scope, b: Scope) {
  return 'projectId' in a
    ? 'projectId' in b && a.projectId === b.projectId
    : 'workerId' in b && b.workerId === a.workerId && b.sessionId === a.sessionId
}
export type Link =
  'Подключение' | 'На связи' | 'Переподключение' | 'Нет связи' | 'Нет доступа' | 'Скрыто' | 'Обновление'
export function useStream(
  scope: Scope,
  cursor: string | undefined,
  receive: (f: Frame) => void,
  refresh: () => Promise<string | undefined>,
  onResume?: () => void,
) {
  const [status, set] = useState<Link>('Подключение')
  const [retry, setRetry] = useState(0)
  const change = useEffectEvent(receive)
  const reset = useEffectEvent(refresh)
  const resume = useEffectEvent(() => onResume?.())
  const key = JSON.stringify(scope)
  const budget = useRef({ key, failures: 0, resets: 0, denied: false, force: false })
  // Replacing a snapshot may also change the cursor. Keep one retry budget per scope.
  function retryNow() {
    budget.current = { key, failures: 0, resets: 0, denied: false, force: true }
    setRetry((n) => n + 1)
  }
  useEffect(() => {
    if (!cursor) return
    const target: Scope = JSON.parse(key)
    if (budget.current.key !== key)
      budget.current = { key, failures: 0, resets: 0, denied: false, force: false }
    const state = budget.current
    let after = cursor,
      version = 0,
      ready = false,
      reconnecting = false,
      needsSnapshot = state.force === true
    state.force = false
    let disconnect: (() => void) | undefined, timer: number
    function stop() {
      version++
      disconnect?.()
      disconnect = undefined
      clearTimeout(timer)
    }
    function broken(denied = false) {
      stop()
      if (denied) {
        state.denied = true
        set('Нет доступа')
        return
      }
      if (state.failures >= policy.retries) {
        set('Нет связи')
        return
      }
      reconnecting = true
      set('Переподключение')
      timer = window.setTimeout(start, policy.backoff(state.failures++))
    }
    async function start() {
      stop()
      if (state.denied) return
      if (document.hidden) {
        set('Скрыто')
        return
      }
      const v = version
      ready = false
      try {
        if (needsSnapshot) {
          set('Обновление')
          const snapshot = await reset()
          if (v !== version) return
          if (!snapshot) return broken()
          after = snapshot
          needsSnapshot = false
          reconnecting = false
        }
        set('Подключение')
        const api = await connect()
        if (v !== version) return
        timer = window.setTimeout(broken, policy.timeout)
        disconnect = api.listen(
          target,
          after,
          (f) => {
            if (v !== version) return
            function recover() {
              needsSnapshot = true
              if (++state.resets > policy.retries) {
                stop()
                set('Нет связи')
                return
              }
              void start()
            }
            if (!equal(target, f.scope) || f.type === 'reset') return recover()
            if (f.type === 'ready') {
              if (ready || f.after !== after) return recover()
              clearTimeout(timer)
              ready = true
              set('На связи')
              if (reconnecting) {
                reconnecting = false
                resume()
              }
              timer = window.setTimeout(() => {
                state.failures = 0
                state.resets = 0
              }, 30000)
              return
            }
            const kind =
              'projectId' in target
                ? 'task.changed'
                : target.sessionId
                  ? 'session.line'
                  : 'worker.changed'
            if (!ready || kind !== f.type || !f.cursor) return recover()
            if (f.cursor === after) return
            try {
              change(f)
              after = f.cursor
            } catch {
              recover()
            }
          },
          (denied) => {
            if (v === version) broken(denied)
          },
        )
      } catch {
        if (v === version) broken()
      }
    }
    document.addEventListener('visibilitychange', start)
    void start()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', start)
    }
  }, [key, cursor, retry])
  return { status, retry: retryNow }
}
