/**
 * Третий адаптер бенча: démonстрация процедуры подключения нового 벤ча
 * (подзадача 7). Интерфейс адаптера: { run(input, ctx) } — возвращает
 * объект результата { score, output } или выбрасывает ошибку. Нет
 * внешних зависимостей — только встроенные модули Node.
 */

const RESULT_SCHEMA = Object.freeze({
  kind: 'object',
  required: ['score', 'output'],
  properties: {
    score: { type: 'number', min: 0, max: 100 },
    output: { type: 'string', minLength: 1 },
  },
});

/** Проверить объект по встроенной схеме. Возвращает массив ошибок (пустой — ок). */
function validate(value, schema, field) {
  const errors = [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${field}: должен быть объектом`);
    return errors;
  }
  for (const req of schema.required) {
    if (!(req in value)) errors.push(`${field}.${req}: обязательное поле`);
  }
  for (const [prop, rule] of Object.entries(schema.properties)) {
    if (!(prop in value)) continue;
    const actual = value[prop];
    if (rule.type === 'string' && typeof actual !== 'string') errors.push(`${field}.${prop}: должна быть строкой`);
    else if (rule.type === 'number' && typeof actual !== 'number') errors.push(`${field}.${prop}: должен быть числом`);
    if (rule.minLength !== undefined && typeof actual === 'string' && actual.length < rule.minLength)
      errors.push(`${field}.${prop}: длина меньше ${rule.minLength}`);
    if (rule.min !== undefined && typeof actual === 'number' && actual < rule.min)
      errors.push(`${field}.${prop}: меньше ${rule.min}`);
    if (rule.max !== undefined && typeof actual === 'number' && actual > rule.max)
      errors.push(`${field}.${prop}: больше ${rule.max}`);
  }
  return errors;
}

export const meta = {
  id: 'demo',
  name: 'Демонстрационный адаптер',
  description: 'Адаптер для демонстрации повторяемой процедуры подключения новогоベンча (подзадача 7).',
};

/**
 * Выполнить тест.
 * input — входные данные теста (по схеме манифеста).
 * ctx — контекст выполнения: { testId, runId, timeoutMs, cwd, env }.
 * Возвращает { score, output }.
 */
export function run(input, ctx) {
  const text =
    typeof input === 'string'
      ? input
      : input && typeof input === 'object'
        ? String(input.text ?? input.prompt ?? input.input ?? '')
        : String(input ?? '');
  const trimmed = text.trim();

  const score = trimmed.length > 0 ? 100 : 0;
  const output = `Демо-тест ${ctx.testId || '-'}: вход принят, длина ${trimmed.length} символов.`;

  const result = { score, output };
  const resultErrors = validate(result, RESULT_SCHEMA, 'result');
  if (resultErrors.length) throw new Error(resultErrors.join('; '));

  return result;
}
