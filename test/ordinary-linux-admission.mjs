import { createServer } from 'node:http';
import { chmod } from 'node:fs/promises';
import { connectAdmission } from './ordinary-linux-socket.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { readOrdinaryBrief } from '../ordinary-tracker-admission.mjs';

// Только одноразовый контур. Контроллер фиксирует маршрут и все поля до выдачи входа runner.
export async function runnerAdmission({ tracker, task, attempt, profile, begin, socketPath }) {
  const token = randomUUID();
  const route = '/dev/tasks/' + task.devId;
  const { brief, rev } = await readOrdinaryBrief({ tracker, task, attempt, profile });
  const identity = { id: task.devId, project: task.project, queueGeneration: task.queueGeneration };
  const expected = {
    by: 'OCWorker',
    executorAdmission: true,
    note: 'Изолированное выполнение кода без публикации.',
    queueClaim: {
      id: task.id,
      generation: task.queueGeneration,
      admission: {
        devId: task.devId,
        project: task.project,
        rev,
        executorId: attempt.executorId,
        profileId: profile.profile,
      },
    },
  };
  let phase = 'read';
  const decision = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    const send = (status, body = {}) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== 'Bearer ' + token) return send(403);
    if (req.method === 'GET' && req.url === route && phase === 'read') {
      phase = 'ready';
      return send(200, { task: { ...identity, status: 'queued', workerMayTake: true, title: brief, rev } });
    }
    if (req.method !== 'POST' || req.url !== route + '/start' || phase !== 'ready') return send(409);
    phase = 'consumed';
    try {
      let bytes = '';
      for await (const part of req) {
        bytes += part;
        assert.ok(bytes.length < 2048);
      }
      assert.deepEqual(JSON.parse(bytes), expected);
      const accepted = await begin();
      assert.equal(accepted.brief, brief);
      assert.equal(accepted.receipt.committedRev, rev + 1);
      const current = (await tracker.request('GET', 'tasks/' + task.devId)).task;
      const result = { ...identity, status: 'doing', rev: rev + 1 };
      for (const [key, value] of Object.entries(result)) assert.equal(current[key], value);
      send(200, { task: result });
      decision.resolve(accepted);
    } catch (error) {
      send(409);
      decision.reject(error);
    }
  });
  if (socketPath) server.listen(socketPath);
  else server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  if (socketPath) await chmod(socketPath, 0o660);
  const local = socketPath && (await connectAdmission(socketPath));
  const url = local?.url ?? 'http://127.0.0.1:' + server.address().port;
  return {
    url,
    token,
    brief,
    accepted: decision.promise,
    async checkReplay() {
      const headers = { Authorization: 'Bearer ' + token };
      const post = () => fetch(url + route + '/start', { headers, method: 'POST', body: JSON.stringify(expected) });
      assert.equal((await post()).status, 409);
      assert.equal((await fetch(url + route, { headers })).status, 409);
    },
    close() {
      local?.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
