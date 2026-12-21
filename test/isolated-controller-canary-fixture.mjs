import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Worker } from '../worker.mjs';
import { IsolatedControllerCanary } from '../isolated-controller-canary.mjs';
const [root, runnerUid, receiverUid, phase] = process.argv.slice(2);
const canary = new IsolatedControllerCanary({
  root,
  controllerUid: process.getuid(),
  runnerUid: Number(runnerUid),
  receiverUid: Number(receiverUid),
});
const noFallback = new Proxy({}, { get: () => assert.fail('Unexpected legacy Executor use') });
const worker = new Worker(
  { stateDir: join(root, 'control'), projects: {}, agentName: 'isolated-fixture' },
  noFallback,
  () => assert.fail('Unexpected legacy sensor'),
  null,
  { isolatedCanary: canary },
);
worker.store.lock();
try {
  assert.deepEqual(worker.store.list(), []);
  const result = await worker.tick();
  assert.equal(result.phase, phase);
  assert.deepEqual(worker.store.list(), []);
  console.log(JSON.stringify(result));
} finally {
  await worker.shutdown();
}
