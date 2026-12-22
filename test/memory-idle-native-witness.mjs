// Независимый наблюдатель systemd и kernel process identity.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
const [directory, id] = process.argv.slice(2);
assert.match(id, /^[a-f0-9]{32}$/);
const output = fs.openSync(path.join(directory, 'witness.jsonl'), 'wx', 0o600);
try {
  while (!fs.existsSync(path.join(directory, 'witness.stop'))) {
    for (const number of [1, 2]) {
      const unit = `ocw-${id}-${number}.service`;
      const reply = spawnSync(
        'systemctl',
        [
          '--user',
          'show',
          unit,
          '--property=LoadState,ActiveState,SubState,MainPID,InvocationID,ControlGroup,ExecMainStatus',
        ],
        { encoding: 'utf8', stdio: 'pipe', timeout: 5000 },
      );
      assert.ok(!reply.error && !reply.signal);
      const observed = reply.stdout;
      const state = Object.fromEntries(
        observed
          .trim()
          .split('\n')
          .map((line) => {
            const i = line.indexOf('=');
            return [line.slice(0, i), line.slice(i + 1)];
          }),
      );
      assert.ok(reply.status === 0 || (reply.status === 1 && state.LoadState === 'not-found'));
      let populated = null;
      if (state.ControlGroup?.startsWith('/')) {
        const file = path.resolve('/sys/fs/cgroup', '.' + state.ControlGroup, 'cgroup.events');
        assert.ok(file.startsWith('/sys/fs/cgroup/'));
        if (fs.existsSync(file)) populated = /^populated ([01])$/m.exec(fs.readFileSync(file, 'utf8'))?.[1];
      }
      const processes = [];
      if (state.ControlGroup?.startsWith('/')) {
        for (const pid of fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
          try {
            const group = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8');
            if (
              !group
                .split('\n')
                .some(
                  (line) => line === '0::' + state.ControlGroup || line.startsWith('0::' + state.ControlGroup + '/'),
                )
            )
              continue;
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            processes.push({
              pid: Number(pid),
              uid: fs.statSync(`/proc/${pid}`).uid,
              started: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
              command: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean),
              group,
            });
          } catch (error) {
            if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
          }
        }
      }
      fs.writeSync(output, JSON.stringify({ at: Date.now(), number, ...state, populated, processes }) + '\n');
    }
    await delay(100);
  }
} finally {
  fs.closeSync(output);
}
