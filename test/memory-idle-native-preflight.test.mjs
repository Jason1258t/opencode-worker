import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { nativeConfig, addNativeTask } from './memory-idle-native-config.mjs';
import { Store } from '../store.mjs';

test('native конфигурация проходит настоящий loadConfig без запуска модели или очереди', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configFile = path.join(root, 'config.json');
  const raw = nativeConfig({
    token: 'a'.repeat(64),
    control: path.join(root, 'control'),
    configFile,
    envFile: path.join(root, 'environment'),
    home: path.join(root, 'agent'),
    trackerCommand: [process.execPath, '/opt/worker/test/memory-idle-native-tracker.mjs'],
    opencode: '/usr/local/bin/opencode',
    model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    repo: root,
    memoryIdleTimeoutMs: 250,
    timeoutMs: 180000,
  });
  fs.writeFileSync(configFile, JSON.stringify(raw));
  const config = loadConfig(configFile);
  assert.equal(config.pollMs, 250);
  assert.equal(config.memoryIdleTimeoutMs, 250);
  assert.equal(config.memoryIdleAutoResume, true);
  assert.equal(config.disk, null);
  assert.equal(config.projects.fixture.autoPushMain, false);
  assert.equal(config.projects.fixture.autoDeploySite, false);
  assert.ok(!fs.existsSync(path.join(root, 'control/queue.db')));
  assert.ok(!fs.existsSync(path.join(root, 'agent')));
  const store = new Store(path.join(root, 'control/queue.db'));
  try {
    const task = addNativeTask(store);
    assert.equal(task.devId, 71021);
    assert.equal(task.queueGeneration, 1);
    assert.equal(task.project, 'fixture');
    assert.deepEqual(task.attempts, []);
  } finally {
    store.close();
  }
});
