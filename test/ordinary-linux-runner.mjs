import { hosted } from './ordinary-hosted-channel.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, writeFile, readdir, rename, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const run = promisify(execFile);
export async function runNative(job) {
  const dir = hosted ? join(hosted, 'output', 'private') : '/tmp/editor-private';
  await mkdir(dir, { mode: 0o700 });
  const repo = join(dir, 'source');
  const env = { HOME: dir, PATH: '/usr/local/bin:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' };
  await run('git', ['clone', '-q', job.bundle, repo], { env });
  const { config, attempt, project, task } = job.runner;
  const environmentFile = join(dir, 'fixture.env');
  await writeFile(
    environmentFile,
    [
      'FREELLMAPI_API_KEY=' + job.key,
      'TFC_PACK_URL=' + job.gateway.url,
      'TFC_PACK_TOKEN=' + job.gateway.token,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const input = {
    task,
    attempt: { ...attempt, dir },
    project: { ...project, repo },
    config: {
      ...config,
      environmentFile,
      freellmapiUrl: job.url,
      opencode: hosted ? join(hosted, 'opencode') : '/opt/fixture/opencode',
      childIdleTimeoutMs: 10000,
      logMaxBytes: 200000,
    },
  };
  const file = join(dir, 'input.json');
  await writeFile(file, JSON.stringify(input));
  const runner = fileURLToPath(new URL('../runner.mjs', import.meta.url));
  await run(process.execPath, [runner, file], { cwd: dir, env, timeout: 60000 }).catch(async (e) => {
    const error = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8').catch(() => '{}')).error;
    throw new Error(error || e.stderr?.slice(-500) || 'Ошибка runner');
  });
  const raw = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'));
  assert.equal(raw.ok, true, raw.error);
  assert.ok(raw.sessionId && raw.agentStarted);
  assert.deepEqual(raw.provenance, {
    queueId: task.id,
    queueGeneration: task.queueGeneration,
    attemptNumber: attempt.number,
    rootSessionId: raw.sessionId,
  });
  const dirs = (await readdir(dir)).filter((n) => n.startsWith('ordinary-review-'));
  assert.equal(dirs.length, 1);
  const snapshot = join(dir, dirs[0]);
  await chmod(snapshot, 0o755);
  await chmod(join(snapshot, 'value.js'), 0o644);
  await rename(snapshot, job.workspace);
  const artifact = JSON.parse(await readFile(join(dir, 'ordinary-review.json'), 'utf8'));
  assert.ok(!JSON.stringify({ raw, artifact }).includes(job.gateway.token));
  return { result: raw, artifact };
}
