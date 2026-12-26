// Temporary v1 extension. Keep separate from generated TaskService schemas.
export const formats = {
  'openai-chat': 'OpenAI Chat',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
}
export type Format = keyof typeof formats
export const harnessNames: Record<string, string> = {
  opencode: 'OpenCode',
  deepseek: 'DeepSeek',
  'claude-code': 'Claude Code',
  codex: 'Codex',
}
export const harnessName = (id: string) => (Object.hasOwn(harnessNames, id) ? harnessNames[id] : id)
export const compatibility: Record<Format, string[]> = {
  'openai-chat': ['opencode', 'deepseek'],
  'openai-responses': ['opencode', 'deepseek', 'codex'],
  'anthropic-messages': ['opencode', 'deepseek', 'claude-code'],
}
export type Settings = {
  name: string
  format: Format
  baseUrl: string
  model: string
  keyRef: string
  enabled: boolean
  revision: number
}
export type Connection = Settings & { id: string; harnesses: string[] }
export type Probe = { ok: boolean; detail: string; latencyMs: number }
export type Observation = {
  model: string
  harness: string
  origin: string
  requests: number
  calls: number
  errors: number
  ttftP95Ms: number | null
  outputTokens: number | null
  passed: number
  failed: number
}
export const reference = /^env:[A-Za-z_][A-Za-z0-9_]*$/
export function validAddress(value: string, format: Format) {
  try {
    const u = new URL(value)
    const loopback =
      u.hostname === 'localhost' || u.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(u.hostname)
    const v1 = /\/v1\/?$/.test(u.pathname)
    return (
      v1 === (format !== 'anthropic-messages') &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && loopback)) &&
      !u.username &&
      !u.password &&
      !/[?#@\\\s]/.test(value) &&
      /^https?:\/\//i.test(value)
    )
  } catch {
    return false
  }
}
export function settings(c: Settings): Settings {
  const { name, format, baseUrl, model, keyRef, enabled, revision } = c
  if (typeof keyRef !== 'string' || !reference.test(keyRef)) throw new Error('Укажите ссылку env:NAME')
  if (!validAddress(baseUrl, format)) throw new Error('Укажите адрес API без пароля и параметров')
  if (
    !name.trim() ||
    !model.trim() ||
    !Object.hasOwn(formats, format) ||
    typeof enabled !== 'boolean' ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  )
    throw new Error('Некорректная конфигурация')
  return { name: name.trim(), format, baseUrl, model: model.trim(), keyRef, enabled, revision }
}
export function connection(raw: Connection): Connection {
  if (
    typeof raw?.id !== 'string' ||
    !raw.id ||
    !Array.isArray(raw.harnesses) ||
    !raw.harnesses.every((h) => typeof h === 'string') ||
    !raw.revision
  )
    throw new Error('Некорректный ответ библиотеки')
  return { id: raw.id, ...settings(raw), harnesses: raw.harnesses }
}
export function observation(row: Observation): Observation {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0
  if (
    ![row.model, row.origin, row.harness].every((value) => typeof value === 'string') ||
    ![row.requests, row.calls, row.errors, row.passed, row.failed].every(count) ||
    (row.outputTokens !== null && !count(row.outputTokens)) ||
    (row.ttftP95Ms !== null && (!Number.isFinite(row.ttftP95Ms) || row.ttftP95Ms < 0))
  )
    throw new Error('Некорректный ответ аналитики')
  return row
}
export function summarize(rows: Observation[]) {
  const sums = {
    requests: 0,
    calls: 0,
    errors: 0,
    passed: 0,
    failed: 0,
    outputTokens: 0 as number | null,
  }
  for (const row of rows) {
    for (const k of ['requests', 'calls', 'errors', 'passed', 'failed'] as const) sums[k] += row[k]
    sums.outputTokens =
      row.outputTokens == null || sums.outputTokens == null ? null : sums.outputTokens + row.outputTokens
  }
  return sums
}
