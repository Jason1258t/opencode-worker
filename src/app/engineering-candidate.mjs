import {
  constants,
  lstatSync,
  openSync,
  writeFileSync,
  fchmodSync,
  fsyncSync,
  closeSync,
  linkSync,
  unlinkSync,
} from 'node:fs';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  rootMigrationDirectory,
  readRootMigrationFile,
  remainingOriginBudget,
  validEngineeringRetryBudget,
  validatePreRegistrationRetirement,
} from '../common/index.mjs';
import {
  validateEngineeringProjectPolicy,
  engineeringCandidateInput,
  mintEngineeringCandidate,
  reusableEngineeringCandidate,
} from '../tasks/index.mjs';
import { configuredModelRoute } from '../providers/index.mjs';
import { readProtectedGatewayRegistry } from './gateway-registry.mjs';

const directory = '/var/lib/ocw-supervised/candidates';
const policyPath = '/etc/ocw/engineering-project-policy.json';
const reject = () => {
  throw Error('Protected engineering candidate held');
};
function readImmutable(path, limit) {
  if ((lstatSync(path).mode & 0o7777) !== 0o444) reject();
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readRootMigrationFile(path, limit)));
}
function durableExisting(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  return readImmutable(path, 1024 * 1024);
}

/**
 * Root-only composition entry point for the future periodic provisioner.
 * readVerified must independently obtain fresh queue, history, canonical checkout,
 * selected public source paths and free route evidence. No request/body or runner
 * value may serve as that reader. Existing migration gate remains mandatory.
 * This only stages a durable candidate; it neither installs units nor calls a
 * server mutation endpoint.
 */
export async function prepareProtectedEngineeringCandidate({ readVerified, migrationGate }) {
  if (
    process.getuid() !== 0 ||
    typeof readVerified !== 'function' ||
    typeof migrationGate?.allows !== 'function' ||
    typeof migrationGate?.records !== 'function'
  )
    reject();
  rootMigrationDirectory(directory);
  const policy = validateEngineeringProjectPolicy(readImmutable(policyPath, 1024 * 1024));
  const { registry, sha256 } = readProtectedGatewayRegistry();
  if (policy.registrySha256 !== sha256) reject();
  const data = await readVerified();
  const retired = '/var/lib/ocw-supervised/pre-registration-retirements';
  if (lstatSync(retired, { throwIfNoEntry: false })) {
    rootMigrationDirectory(retired);
    for (const n of readdirSync(retired).filter((n) => /^[a-f0-9]{32}\.signed\.json$/.test(n))) {
      const p = join(retired, n);
      if ((lstatSync(p).mode & 0o7777) !== 0o400) reject();
      const envelope = JSON.parse(readRootMigrationFile(p, 1048576));
      if (envelope.record?.candidate?.request?.queueId !== data.task.id) continue;
      const old = migrationGate.records().find((p) => p.seed.queueId === data.task.id)?.seed;
      if (!old) reject();
      validatePreRegistrationRetirement(
        {
          schema: 1,
          kind: 'pre-registration-cancelled-v1',
          priorTaskSha256: old.taskSha256,
          finalEnvelope: envelope,
          poolPublicKey: readRootMigrationFile('/etc/ocw-supervised/pool-signing.pub', 8192).toString('utf8'),
        },
        old,
        data.taskRef.slice(0, data.taskRef.lastIndexOf(':') + 1),
      );
      reject();
    }
  }
  const now = Date.now();
  const route = configuredModelRoute(registry, data.executorId, data.modelId, now);
  const retryBudget = remainingOriginBudget(migrationGate.records(), data.task.id);
  if (retryBudget !== null && !validEngineeringRetryBudget(retryBudget, data.task.queueGeneration, data.task.id))
    reject();
  const input = engineeringCandidateInput({
    ...data,
    policy,
    registrySha256: sha256,
    route,
    retryBudget: retryBudget ?? undefined,
    now,
    migrationAllows: (task, row) => migrationGate.allows(task, row),
  });
  const path = join(directory, input.key + '.json');
  const prior = durableExisting(path);
  if (prior) return reusableEngineeringCandidate(prior, input, now);
  const candidate = mintEngineeringCandidate(input);
  const temp = join(directory, '.candidate-' + randomBytes(16).toString('hex'));
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(candidate));
      fchmodSync(fd, 0o444);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return reusableEngineeringCandidate(durableExisting(path), input, Date.now());
    }
  } finally {
    unlinkSync(temp);
  }
  const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
  return candidate;
}
