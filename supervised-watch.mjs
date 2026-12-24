import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { loadDispatchEnrollment } from './supervised-broker.mjs';
import { serveSupervisedLiveWitness } from './supervised-live-witness.mjs';
import { SupervisedProcessWitness } from './supervised-process-witness.mjs';
import {
  ENGINEERING_PROFILE,
  ENGINEERING_UNIT_RUNTIME_SECONDS,
  ENGINEERING_WITNESS_GRACE_MS,
} from './src/common/index.mjs';
const deny = () => {
  throw Error('Не подтверждено наблюдение процесса');
};
const exists = (path) => Boolean(lstatSync(path, { throwIfNoEntry: false }));

// Observational only: short launch authorization still controls start, while
// the witness must remain alive through the independently bounded runner.
export function supervisedWitnessDeadline(e, authorization) {
  if (!authorization) return e.admission.expiresAt + 60000;
  if (e.request?.profileId === ENGINEERING_PROFILE)
    return Math.min(
      authorization.validUntil + ENGINEERING_UNIT_RUNTIME_SECONDS * 1000,
      e.admission.expiresAt + ENGINEERING_WITNESS_GRACE_MS,
    );
  return Math.min(authorization.validUntil + 180000, e.admission.expiresAt + 180000);
}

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
    const deadline = supervisedWitnessDeadline(e, authorization);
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
