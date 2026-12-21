// Runs ONLY inside the dedicated throwaway Linux OCI stage with no network or host writes.
// Test owns its tmpfs fixture. Never point it at host paths/production units.
import assert from 'node:assert/strict';
import { chmodSync, chownSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DAILY_INPUT } from '../daily-report-input.mjs';

assert.equal(process.platform, 'linux');
assert.equal(process.getuid(), 0);
assert.equal(process.env.OCW_DAILY_BOUNDARY_FIXTURE, 'networkless-oci-tmpfs');
const EXPORTER = 21001;
const RUNNER = 21002;
const PUBLISHER = 21003;
const controllerDir = '/var/lib/fixture-controller';
const queue = controllerDir + '/queue.db';
const inbox = '/var/lib/ocw-daily-inbox';
const creds = '/var/lib/fixture-credentials';
const states = '/var/lib/fixture-publisher';
const credentialFile = creds + '/pack-daily-reports';
const importSource = new URL('../daily-report-input.mjs', import.meta.url).href;
const entry = fileURLToPath(new URL('../daily-report-service.mjs', import.meta.url));

function privateDirectory(dir, uid, gid, mode) {
  // Non-recursive, no replacement; an unexpected existing directory is an error.
  mkdirSync(dir, { mode: 0o700 });
  chownSync(dir, uid, gid);
  chmodSync(dir, mode);
}
function asUid(uid, args, extraEnv = {}) {
  const cmd = ['--reuid=' + uid, '--regid=' + uid, '--clear-groups', '--no-new-privs', process.execPath, ...args];
  const result = spawnSync('/usr/bin/setpriv', cmd, {
    encoding: 'utf8',
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', ...extraEnv },
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, 'Fixture process under UID ' + uid + ' failed: ' + result.stderr);
  return result.stdout.trim();
}
function snippet(uid, body, extraEnv) {
  return asUid(
    uid,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    assert.equal(process.getuid(),${uid});
    assert.equal(process.getgid(),${uid});
    assert.deepEqual(process.getgroups(),[${uid}]);
    ${body}
  `,
    ],
    extraEnv,
  );
}
const denied = (fn) => `assert.throws(()=>${fn}, {code:'EACCES'});`;

// Fixture root has no DAC override. Its group allows setting and inspecting the
// setgid inbox; all actual test actors start with supplementary groups cleared.
process.setgroups([PUBLISHER]);
privateDirectory(controllerDir, EXPORTER, EXPORTER, 0o700);
privateDirectory(inbox, EXPORTER, PUBLISHER, 0o2750);
mkdirSync(creds, { mode: 0o700 });
// Structurally valid fake literal; no corresponding credential exists anywhere.
writeFileSync(credentialFile, 'tfc_daily_000000000000_' + 'x'.repeat(43), { mode: 0o400, flag: 'wx' });
chownSync(credentialFile, PUBLISHER, PUBLISHER);
chownSync(creds, PUBLISHER, PUBLISHER);
privateDirectory(states, PUBLISHER, PUBLISHER, 0o700);

snippet(
  EXPORTER,
  `
  const {exportDailyInput}=await import(${JSON.stringify(importSource)});
  process.umask(0o077);
  const db=new DatabaseSync(${JSON.stringify(queue)});
  db.exec(\`CREATE TABLE tasks(id text,dev_id integer,data text);
    CREATE TABLE attempt_results(task_id text,number integer,outcome text,reason text,result text);
    CREATE TABLE attempt_release(task_id text,number integer,receipt text);\`);
  try { exportDailyInput(db,{timeZone:'UTC',version:'0.13.2'}); } finally { db.close(); }
  assert.equal(process.env.CREDENTIALS_DIRECTORY,undefined);
  ${denied(`readFileSync(${JSON.stringify(credentialFile)})`)}
  ${denied(`writeFileSync(${JSON.stringify(states + '/untouched')},'not written')`)}
`,
);
const file = statSync(DAILY_INPUT);
assert.equal(file.uid, EXPORTER);
assert.equal(file.gid, PUBLISHER);
assert.equal(file.mode & 0o777, 0o640);

snippet(
  RUNNER,
  `
  assert.equal(process.env.CREDENTIALS_DIRECTORY,undefined);
  ${denied(`readFileSync(${JSON.stringify(credentialFile)})`)}
  ${denied(`readFileSync(${JSON.stringify(queue)})`)}
  ${denied(`readFileSync(${JSON.stringify(DAILY_INPUT)})`)}
  ${denied(`writeFileSync(${JSON.stringify(DAILY_INPUT)},'not written')`)}
  ${denied(`writeFileSync(${JSON.stringify(inbox + '/other')},'not written')`)}
`,
);

const deployEnv = {
  CREDENTIALS_DIRECTORY: creds,
  STATE_DIRECTORY: states,
  OCW_DAILY_PUBLISH: '1',
  OCW_DAILY_REPORT_TZ: 'UTC',
  OCW_PACK_REPORT_ORIGIN: 'https://127.0.0.1:9',
  OCW_DAILY_EXPORTER_UID: String(EXPORTER),
  OCW_DAILY_RUNNER_UID: String(RUNNER),
  OCW_DAILY_FIRST_DATE: '2000-01-01',
};
const early = asUid(PUBLISHER, [entry], { ...deployEnv, OCW_DAILY_FIRST_DATE: '2999-01-01' });
assert.deepEqual(JSON.parse(early), { state: 'not-ready', reason: 'before-isolated-day' });
snippet(PUBLISHER, `assert.throws(()=>readFileSync(${JSON.stringify(states + '/outbox.sqlite')}),{code:'ENOENT'});`);
const output = asUid(PUBLISHER, [entry], deployEnv);
assert.deepEqual(JSON.parse(output), { state: 'pending', reason: 'network' });
snippet(
  PUBLISHER,
  `
  const db = new DatabaseSync(${JSON.stringify(states + '/outbox.sqlite')}, {readOnly:true});
  try {
    const row=db.prepare('SELECT state,attempts,body FROM daily_outbox').get();
    assert.equal(row.state,'pending');
    assert.equal(row.attempts,1);
    assert.deepEqual(JSON.parse(row.body).payload.entries,[]);
  } finally { db.close(); }
  ${denied(`readFileSync(${JSON.stringify(queue)})`)}
  ${denied(`writeFileSync(${JSON.stringify(DAILY_INPUT)},'not written')`)}
`,
);
snippet(RUNNER, denied(`readFileSync(${JSON.stringify(states + '/outbox.sqlite')})`));
console.log(
  'PASS distinct Linux credentials and group permissions, production publisher entrypoint seals input; runtime network denied by fixture',
);
