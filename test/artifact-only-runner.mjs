import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ARTIFACT_ONLY_MODE,
  artifactGrantDigest,
  NVIDIA_ARTIFACT_KEY,
  nvidiaArtifactEnvironment,
  requireNvidiaArtifactContract,
} from '../artifact-only-runner.mjs';

const task = { id: 'synthetic-queue-id', devId: 7, project: 'fixture', queueGeneration: 3 };
const config = {
  provider: 'nvidia',
  agentName: 'ocworker',
  model: 'nvidia/fixture/synthetic',
  freellmapiPilotFiles: {
    7: { project: 'fixture', expectedFile: 'review.md', files: ['source.md'], prompt: 'Summarize source' },
  },
  nvidiaArtifactOnly: {
    queueId: task.id,
    devId: task.devId,
    project: task.project,
    queueGeneration: task.queueGeneration,
    trackerRev: 4,
    model: 'nvidia/fixture/synthetic',
    sourceCommit: 'c'.repeat(40),
  },
};
const payload = {
  config,
  task,
  attempt: {
    executionMode: ARTIFACT_ONLY_MODE,
    pilot: true,
    artifactGrant: {
      trackerRev: 4,
      digest: artifactGrantDigest(config.nvidiaArtifactOnly, config.freellmapiPilotFiles[7]),
    },
  },
  slot: 'nvidia',
  fileEnv: { [NVIDIA_ARTIFACT_KEY]: 'synthetic-inference-credential', NVIDIA_API_KEY: 'synthetic-standard-credential' },
};
const accepted = requireNvidiaArtifactContract(payload);
for (const mutate of [
  (x) => delete x.config.nvidiaArtifactOnly,
  (x) => (x.slot = 'freellmapi'),
  (x) => delete x.attempt.executionMode,
  (x) => (x.attempt.executionMode = 'bogus'),
  (x) => (x.attempt.pilot = false),
  (x) => (x.attempt.recovery = {}),
  (x) => x.task.queueGeneration++,
  (x) => (x.task.id += '-different'),
  (x) => (x.task.project = 'different'),
  (x) => x.task.devId++,
  (x) => (x.config.model = 'nvidia/wrong'),
  (x) => delete x.config.freellmapiPilotFiles[7].expectedFile,
  (x) => delete x.fileEnv[NVIDIA_ARTIFACT_KEY],
  (x) => (x.fileEnv[NVIDIA_ARTIFACT_KEY] = x.fileEnv.NVIDIA_API_KEY),
  (x) => (x.fileEnv.FREELLMAPI_API_KEY = x.fileEnv[NVIDIA_ARTIFACT_KEY]),
]) {
  const x = structuredClone(payload);
  mutate(x);
  assert.throws(() => requireNvidiaArtifactContract(x), /точный защищённый допуск/);
}
const env = nvidiaArtifactEnvironment({ home: '/fixture/empty', ...accepted });
const isolated = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
assert.equal(env.NVIDIA_API_KEY, undefined);
assert.equal(env.FREELLMAPI_API_KEY, undefined);
assert.equal(env.SSH_AUTH_SOCK, undefined);
assert.equal(env[NVIDIA_ARTIFACT_KEY], accepted.key);
assert.equal(isolated.provider['nvidia-artifact'].options.baseURL, 'https://integrate.api.nvidia.com/v1');
assert.deepEqual(isolated.enabled_providers, ['nvidia-artifact']);
assert.deepEqual(Object.keys(isolated.provider['nvidia-artifact'].models), ['fixture/synthetic']);
assert.deepEqual(isolated.mcp, {});
assert.equal(isolated.permission['*'], 'deny');
assert.equal(isolated.permission.external_directory, 'deny');
assert.equal(isolated.permission.bash, undefined);
assert.ok(!env.OPENCODE_CONFIG_CONTENT.includes(accepted.key));
console.log(
  'PASS artifact-only runner: bound generation, affirmative opt-in, dedicated inference credential and restricted provider',
);

// Exercise the actual runner entrypoint: malformed execution mode must not invoke even the model
// binary or the tracker; the normal NVIDIA launcher path is deliberately not available.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-artifact-gate-'));
try {
  const marker = path.join(root, 'model-invoked');
  const opencode = path.join(root, 'forbidden-model-command');
  await fs.writeFile(opencode, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  const input = {
    task,
    provider: 'nvidia',
    project: { repo: path.join(root, 'nonexistent'), profile: 'preparation' },
    attempt: { executionMode: ARTIFACT_ONLY_MODE, pilot: false, number: 1, dir: root },
    config: { ...config, opencode, environmentFile: path.join(root, 'empty.env') },
  };
  const inputPath = path.join(root, 'input.json');
  await fs.writeFile(inputPath, JSON.stringify(input));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../runner.mjs', import.meta.url)), inputPath], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(result.status, 1, result.stderr);
  const output = JSON.parse(await fs.readFile(path.join(root, 'result.json'), 'utf8'));
  assert.equal(output.agentStarted, false);
  assert.match(output.error, /точный защищённый допуск/);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
} finally {
  await fs.rm(root, { force: true, recursive: true });
}
