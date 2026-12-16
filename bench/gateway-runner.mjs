/**
 * Выполняет один запуск адаптера бенча в изолированном дочернем процессе.
 * Читает конфигурацию из stdin (JSON), пишет результат в stdout (JSON).
 * Используется bench/gateway.mjs. Нет внешних зависимостей.
 */

let stdin = '';
process.stdin.on('data', (chunk) => {
  stdin += chunk;
});
process.stdin.on('end', async () => {
  try {
    const { adapter, input, ctx } = JSON.parse(stdin || '{}');
    const mod = await import(adapter);
    const runFn = mod && (mod.run ?? (mod.default && mod.default.run) ?? mod.default);
    if (typeof runFn !== 'function') throw new Error('адаптер не экспортирует функцию run');
    const result = await runFn(input, ctx);
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
    process.exit(0);
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(error.message ?? error) }) + '\n');
    process.exit(1);
  }
});
