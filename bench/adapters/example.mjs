/**
 * Пример адаптера бенча для демонстрации контракта шлюза (подзадача 3).
 * Интерфейс адаптера: { run(input, ctx) } — возвращает объект результата или
 * выбрасывает ошибку при некорректном входе. Нет внешних зависимостей.
 */

const INPUT_SCHEMA = Object.freeze({
  kind: 'object',
  required: ['prompt'],
  properties: {
    prompt: { type: 'string', minLength: 1 },
    expected: { type: 'string', optional: true },
  },
});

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
  id: 'example',
  name: 'Пример адаптера',
  description: 'Возвращает фиксированный результат для демонстрации контракта шлюза.',
};

/**
 * Выполнить тест.
 * input — входные данные теста (по схеме манифеста).
 * ctx — контекст выполнения: { testId, runId, timeoutMs, cwd, env }.
 * Возвращает { score, output }.
 */
export function run(input, ctx) {
  const inputErrors = validate(input, INPUT_SCHEMA, 'input');
  if (inputErrors.length) throw new Error(inputErrors.join('; '));

  const score = 100;
  const output =
    `Пример результата для теста ${ctx.testId}: вход «${input.prompt}» обработан.` +
    (input.expected ? ` Ожидалось: ${input.expected}` : '');

  const result = { score, output };
  const resultErrors = validate(result, RESULT_SCHEMA, 'result');
  if (resultErrors.length) throw new Error(resultErrors.join('; '));

  return result;
}
