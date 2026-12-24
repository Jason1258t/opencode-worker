import { createHash } from 'node:crypto';
import { ENGINEERING_PROFILE, ENGINEERING_DOCUMENT_BYTES } from './src/common/index.mjs';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import * as fs from 'node:fs';
import { dispatchScopeHash, loadDispatchEnrollment, writeOnce } from './supervised-broker.mjs';
import { brokerCommand } from './supervised-broker-cli.mjs';
import { createSupervisedLiveReader } from './supervised-live-witness.mjs';
import { registerTaskServiceAdmission } from './task-service-reconciliation.mjs';
import { validateSupervisedDocuments } from './ordinary-fixed-unit.mjs';
const deny = () => {
  throw Error('Регистрация физического запуска удержана');
};
export function readRegistrationFile(path, uid, limit) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== uid || (st.mode & 0o7777) !== 0o444 || st.size > limit) deny();
    const raw = Buffer.alloc(st.size + 1);
    if (fs.readSync(fd, raw) !== st.size) deny();
    const bytes = raw.subarray(0, st.size);
    return {
      data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      hash: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}
export function registrationArchive(id) {
  const { root, enrollment: e } = loadDispatchEnrollment(id);
  const scopeHash = dispatchScopeHash(e);
  const { data: spec, hash: documentsHash } = readRegistrationFile(
    join(root, 'documents.json'),
    0,
    e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_DOCUMENT_BYTES : 65536,
  );
  validateSupervisedDocuments(spec, e);
  const directory = join(root, 'activation'),
    st = fs.lstatSync(directory);
  if (!st.isDirectory() || st.uid !== e.controllerUid || (st.mode & 0o7777) !== 0o755 || spec.scopeHash !== scopeHash)
    deny();
  return { directory, root, e, spec, scopeHash, documentsHash };
}
export function registrationContext(id) {
  const info = registrationArchive(id);
  const { e, root } = info;
  if (e.admission.expiresAt <= Date.now() || fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false })) deny();
  return info;
}

export function readRegistration(id) {
  const { directory, root, e, spec, scopeHash, documentsHash } = registrationContext(id);
  const { data: record } = readRegistrationFile(join(directory, 'registered.json'), e.controllerUid, 2048);
  const { data: launched } = readRegistrationFile(join(root, 'enrollment.json'), 0, 16384);
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (
    !record ||
    !isDeepStrictEqual(launched.admission, e.admission) ||
    !isDeepStrictEqual(launched.request, e.request) ||
    !/^[0-9a-f]{32}$/.test(launched.managerInvocation) ||
    typeof record.pid !== 'string' ||
    !/^[1-9][0-9]{0,14}$/.test(record.pid) ||
    !isDeepStrictEqual(record, {
      scopeHash,
      documentsHash,
      boot,
      invocation: launched.managerInvocation,
      pid: record.pid,
    })
  )
    deny();
  return { record, spec };
}

// Сначала два чтения независимого witness и точная квитанция TaskService.
// Отдельная запись активации публикуется только после сохранения в контроллере.
export async function registerPhysicalLaunch(id, { controller, taskService }) {
  const initial = registrationContext(id);
  if (process.getuid() !== initial.e.controllerUid) deny();
  const live = createSupervisedLiveReader(id);
  let frame;
  const result = await registerTaskServiceAdmission({
    controller,
    taskService,
    readLaunchAuthorization: (observed) => {
      const current = readRegistrationFile(join(initial.root, 'enrollment.json'), 0, 16384).data;
      if (
        !isDeepStrictEqual(current.admission, initial.e.admission) ||
        !isDeepStrictEqual(current.request, initial.e.request) ||
        current.managerInvocation !== observed.launch.invocation
      )
        deny();
      return current.launchAuthorization;
    },
    readTrustedLaunch: async () => {
      frame = await live();
      if (
        !isDeepStrictEqual(frame.request, initial.e.request) ||
        frame.ref !== initial.e.ref ||
        frame.devId !== initial.e.devId
      )
        deny();
      return frame;
    },
  });
  if (result?.state !== 'admitted') deny();
  const current = await brokerCommand(id, 'inspect');
  const { boot, invocation, pid } = frame.launch;
  if (
    current.state !== 'dispatched' ||
    current.drained !== false ||
    current.managerInvocation !== invocation ||
    current.boot !== boot ||
    current.pid !== pid ||
    !isDeepStrictEqual(registrationContext(id), initial)
  )
    deny();
  const { directory, scopeHash, documentsHash } = initial;
  const record = { scopeHash, documentsHash, boot, invocation, pid };
  try {
    writeOnce(directory, 'registered.json', record);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!isDeepStrictEqual(readRegistration(id).record, record)) deny();
  return result;
}
