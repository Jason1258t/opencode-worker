import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { loadDispatchEnrollment } from './supervised-broker.mjs';
import { serveSupervisedLiveWitness } from './supervised-live-witness.mjs';
import { SupervisedProcessWitness } from './supervised-process-witness.mjs';
const deny = () => {
  throw Error('Не подтверждено наблюдение процесса');
};
const exists = (path) => Boolean(lstatSync(path, { throwIfNoEntry: false }));

// Запускается до dispatch. Свидетельство старта возникает только по живому запросу контроллера.
async function watch(id) {
  const { root, enrollment: e } = loadDispatchEnrollment(id);
  if (process.getuid() !== e.witnessUid) deny();
  const cancelled = () => exists(join(root, 'cancelled'));
  while (!exists(join(root, 'enrollment.json'))) {
    if (cancelled()) return;
    if (Date.now() >= e.admission.expiresAt) deny();
    await wait(100);
  }
  const witness = new SupervisedProcessWitness(id);
  const service = await serveSupervisedLiveWitness(id);
  try {
    const authorization = witness.enrollment.launchAuthorization;
    // Observational deadline only: it never authorizes inference, and the
    // fixed runner/gate still enforce their own physical runtime and free cap.
    const deadline = authorization
      ? Math.min(authorization.validUntil + 180000, e.admission.expiresAt + 180000)
      : e.admission.expiresAt + 60000;
    while (!cancelled() && Date.now() < deadline) {
      if (exists(join(root, 'witness/launch.json'))) {
        const result = witness.terminal();
        if (['process-exited-success', 'definitive-process-failure'].includes(result.phase)) return;
        if (result.phase === 'held-invocation') deny();
      }
      await wait(500);
    }
    if (!cancelled()) deny();
  } finally {
    service.close();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) deny();
    await watch(process.argv[2]);
  } catch {
    console.error('Не подтверждено наблюдение процесса');
    process.exitCode = 78;
  }
}
