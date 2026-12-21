import { readlinkSync } from 'node:fs';
import { hosted, hostedRole } from './ordinary-hosted-channel.mjs';
import { access, constants, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { runNative } from './ordinary-linux-runner.mjs';
import { connectAdmission } from './ordinary-linux-socket.mjs';

hostedRole(10483);
const file = join(hosted, 'input', 'input.json');
assert.equal(process.argv[2], file);
const input = JSON.parse(await readFile(file, 'utf8'));
const systemd = process.env.INVOCATION_ID;
assert.match(systemd, /^[a-f0-9]{32}$/);
for (const path of [input.queue, input.pack, join(hosted, 'witness', 'marker')]) {
  await assert.rejects(readFile(path), { code: 'EACCES' });
}
for (const socket of [
  '/run/dbus/system_bus_socket',
  '/run/systemd/private',
  '/run/docker.sock',
  '/run/containerd/containerd.sock',
]) {
  await assert.rejects(access(socket, constants.W_OK), (error) => ['ENOENT', 'EACCES', 'EROFS'].includes(error.code));
}
const workspace = join(hosted, 'output', 'edit');
for (let i = 0; i < 400; i++) {
  const bytes = await readFile(join(hosted, 'grant', 'release.json'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (bytes) {
    const { url, key, network, ...grant } = JSON.parse(bytes);
    assert.equal(network, readlinkSync('/proc/self/ns/net'));
    assert.deepEqual(grant, { ...input, systemd });
    assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
    await mkdir(workspace, { mode: 0o755 });
    const secret = JSON.parse(await readFile(join(hosted, 'admission', 'runner.json'), 'utf8'));
    assert.equal(secret.runner.task.id, input.queueId);
    assert.equal(secret.invocation, input.invocation);
    assert.equal(secret.systemd, systemd);
    const connection = await connectAdmission(join(hosted, 'admission', 'start.sock'));
    const result = await runNative({
      workspace,
      url,
      key,
      runner: secret.runner,
      bundle: join(hosted, 'admission', 'source.bundle'),
      gateway: { url: connection.url, token: secret.token },
    }).finally(() => connection.close());
    await writeFile(join(hosted, 'output', 'execution.json'), JSON.stringify({ ...result, systemd }), {
      flag: 'wx',
      mode: 0o644,
    });
    break;
  }
  assert.ok(i < 399);
  await delay(50);
}
