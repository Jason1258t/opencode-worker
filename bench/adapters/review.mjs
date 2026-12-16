/**
 * Второй адаптер бенча: ревью входного кода/текста.
 * Интерфейс адаптера: { run(input, ctx) } — возвращает объект результата или
 * выбрасывает ошибку при некорректном входе. Нет внешних зависимостей.
 *
 * input — строка или объект { text, code, prompt, ... }.
 * ctx — контекст выполнения: { testId, runId, timeoutMs, cwd, env }.
 * Возвращает { score, output }.
 */

const RESULT_SCHEMA = Object.freeze({
  kind: 'object',
  required: ['score', 'output'],
  properties: {
    score: { type: 'number', min: 0, max: 100 },
    output: { type: 'string', minLength: 1 },
  },
});

/** Извлечь анализируемый текст из разных форм входа. */
function extractText(input) {
  if (typeof input === 'string') return input;
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    return String(input.text ?? input.code ?? input.prompt ?? input.input ?? '');
  }
  return String(input ?? '');
}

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
  id: 'review',
  name: 'Адаптер ревью кода/текста',
  description: 'Анализирует входной код/текст, находит проблемы и возвращает оценку и отчёт.',
};

/**
 * Выполнить ревью входа.
 * input — строка или объект с полем text/code/prompt.
 * ctx — контекст выполнения: { testId, runId, timeoutMs, cwd, env }.
 * Возвращает { score, output }.
 */
export function run(input, ctx) {
  const text = extractText(input);
  const trimmed = text.trim();

  const issues = [];
  if (!trimmed) issues.push('пустой вход — нечего ревьюить');
  if (text.includes('==') && !text.includes('===')) issues.push('нестрогое сравнение «==» вместо «===»');
  if (text.includes('eval(')) issues.push('использование eval() — риск безопасности');
  if (text.includes('var ')) issues.push('устаревшее объявление «var» вместо «let/const»');

  const score = Math.max(0, 100 - issues.length * 25);
  const output =
    `Ревью теста ${ctx.testId || '-'}: вход 분석 выполнен. Найдено проблем: ${issues.length}.` +
    (issues.length ? ` ${issues.join('. ')}.` : ' Проблем не обнаружено.');

  const result = { score, output };
  const resultErrors = validate(result, RESULT_SCHEMA, 'result');
  if (resultErrors.length) throw new Error(resultErrors.join('; '));

  return result;
}
