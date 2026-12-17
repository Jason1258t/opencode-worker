/**
 * Повторяемая процедура подключения новогоベンча (подзадача 7).
 *
 * Принимает путь к манифестуベンча (и опционально путь к адаптеру),
 * выполняет валидацию манифеста, регистрацию в реестре и пробный прогон
 * через сквозной конвейер (runPipeline). Демонстрирует, что процедуру
 * можно выполнить повторно для любого другогоベンча.
 *
 * Нет внешних зависимостей — только встроенные модули Node.
 *
 * Использование:
 *   node bench/connect-bench.mjs <путь-к-манифесту.json> [путь-к-адаптеру.mjs]
 *
 * Выходной код: 0 —ベンч прошёл pipeline (verdict passed), ненулевой — иначе.
 */

import { loadManifest } from './manifest.mjs';
import { register, get } from './registry.mjs';
import { runPipeline } from './pipeline.mjs';
import createGateway from './gateway.mjs';
import { createCache } from './cache.mjs';
import { judge } from './judge.mjs';

function log(...args) {
  console.log('[connect-bench]', ...args);
}

/** Подключитьベンч по манифесту: валидация → регистрация → пробный прогон. */
async function connectBench({ manifestFile, model, environment, datasetVersion } = {}) {
  const steps = [];

  // Шаг 1 — загрузить и валидировать манифест.
  const loaded = loadManifest(manifestFile);
  steps.push({ step: 'manifest.load', ok: loaded.ok, errors: loaded.errors });
  if (!loaded.ok || !loaded.manifest) {
    throw new Error(`манифест не загружен: ${loaded.errors.join('; ')}`);
  }
  const manifest = loaded.manifest;
  log(`манифест загружен: id=${manifest.id} v=${manifest.version}`);

  // Шаг 2 — зарегистрировать в реестре (повторная регистрация того же id — ошибка).
  const existing = get(manifest.id);
  if (existing) {
    log(`бенч «${manifest.id}» уже зарегистрирован — повторная регистрация пропущена`);
  } else {
    const reg = register(manifest, { source: manifestFile });
    steps.push({ step: 'registry.register', ok: reg.ok, id: reg.id, errors: reg.errors });
    if (!reg.ok) {
      throw new Error(`регистрация не удалась: ${reg.errors.join('; ')}`);
    }
    log(`зарегистрирован в реестре: id=${reg.id}`);
  }

  // Шаг 3 — пробный прогон через сквозной конвейер.
  const gateway = createGateway({ runsDir: '/tmp/ocw-bench-connect-runs' });
  const cache = createCache({ cacheDir: '/tmp/ocw-bench-connect-cache' });

  const result = await runPipeline({
    manifest,
    model: model || { capabilities: manifest.capabilities || [], role: manifest.role, tasks: manifest.tasks || [] },
    environment: environment || { network: false, files: false, worktree: false },
    gateway,
    cache,
    judgeFn: judge,
    datasetVersion: datasetVersion || manifest.datasetHash,
  });

  steps.push({
    step: 'pipeline.run',
    ok: result.verdict === 'passed',
    verdict: result.verdict,
    score: result.score,
    reason: result.reason,
    testResults: result.testResults.map((r) => ({
      id: r.test.id,
      judge: r.judgeVerdict.verdict,
      run: r.runResult.status,
    })),
  });

  log(`конвейер: verdict=${result.verdict} score=${result.score} reason=${result.reason}`);

  return {
    ok: result.verdict === 'passed',
    manifestId: manifest.id,
    steps,
    result,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const manifestFile = args[0];
  if (!manifestFile) {
    console.error('Использование: node bench/connect-bench.mjs <путь-к-манифесту.json> [путь-к-адаптеру.mjs]');
    process.exit(2);
  }

  let outcome;
  try {
    outcome = await connectBench({ manifestFile });
  } catch (error) {
    console.error(`ошибка подключенияベンча: ${error.message}`);
    process.exit(1);
  }

  if (outcome.ok) {
    log(`ベンч «${outcome.manifestId}» подключён и прошёл pipeline (verdict passed).`);
    process.exit(0);
  } else {
    console.error(`ベンч «${outcome.manifestId}» не прошёл pipeline: ${outcome.result.reason}`);
    process.exit(1);
  }
}

main();
