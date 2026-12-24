#!/usr/bin/env node
// Чтение исторических свидетельств под отдельным UID контроллера. Никаких запусков или команд трекеру.
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { loadSupervisedEnrollment, readWitnessFrame } from './supervised-process-witness.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hex32 = /^[a-f0-9]{32}$/;
const hex64 = /^[a-f0-9]{64}$/;
const slug = /^[a-z][a-z0-9-]{0,47}$/;
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).sort().join(',') === keys.split(',').sort().join(',');
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const fail = () => {
  throw new Error('Нет точного независимого свидетельства');
};

/** Историческая идентичность; эта функция не утверждает, что процесс сейчас жив. */
export function validateSupervisedLaunch(enrollment, frame) {
  const { admission, request, ref, devId } = enrollment;
  const launch = frame?.launch;
  if (
    !exact(frame, 'ref,devId,launch,request') ||
    frame.ref !== ref ||
    frame.devId !== devId ||
    !isDeepStrictEqual(frame.request, request) ||
    !exact(launch, 'admission,boot,invocation,cgroup,pid') ||
    !isDeepStrictEqual(launch.admission, admission) ||
    !uuid.test(launch.boot ?? '') ||
    !hex32.test(launch.invocation ?? '') ||
    launch.invocation !== enrollment.managerInvocation ||
    launch.cgroup !== `/system.slice/ocw-supervised-${admission.id}.service` ||
    typeof launch.pid !== 'string' ||
    !/^[1-9][0-9]{0,14}$/.test(launch.pid)
  )
    fail();
  return structuredClone(frame);
}

export function supervisedEffectBinding(enrollment, frame) {
  const { launch } = validateSupervisedLaunch(enrollment, frame);
  const { request, admission, devId } = enrollment;
  return {
    admissionId: admission.id,
    executorId: request.executorId,
    profileId: request.profileId,
    boot: launch.boot,
    invocation: launch.invocation,
    cgroup: launch.cgroup,
    claimIdentity: request.claimIdentity,
    queueId: request.queueId,
    generation: request.generation,
    attempt: request.attempt,
    devId,
    project: request.project,
    baseRev: request.expectedRev + 1,
  };
}

export function validateSupervisedTerminal(enrollment, frame, terminal, binding) {
  const expected = supervisedEffectBinding(enrollment, frame);
  if (
    !isDeepStrictEqual(binding, expected) ||
    !exact(terminal, 'admission,boot,cgroup,exit,invocation,phase') ||
    !isDeepStrictEqual(terminal.admission, enrollment.admission) ||
    !['boot', 'cgroup', 'invocation'].every((key) => terminal[key] === expected[key]) ||
    !(
      (terminal.phase === 'process-exited-success' && terminal.exit === 0) ||
      (terminal.phase === 'definitive-process-failure' &&
        Number.isSafeInteger(terminal.exit) &&
        terminal.exit > 0 &&
        terminal.exit <= 255)
    )
  )
    fail();
  return structuredClone(terminal);
}

/** Эффект подтверждает отдельный оператор; отсутствие файла означает ожидание, а не отсутствие эффекта. */
export function validateSupervisedEffect(effect, binding, checkerId, now = Date.now()) {
  if (
    !exact(
      effect,
      binding.profileId === 'bounded-engineering-v1' && Object.hasOwn(effect ?? {}, 'completionId')
        ? 'binding,checkerId,checks,completionId,delivery,fence,kind,recordedAt,reportId,schema'
        : 'binding,checkerId,checks,delivery,fence,kind,recordedAt,reportId,schema',
    ) ||
    (effect?.completionId !== undefined &&
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(effect.completionId)) ||
    effect.schema !== 1 ||
    typeof checkerId !== 'string' ||
    !slug.test(checkerId) ||
    effect.checkerId !== checkerId ||
    !isDeepStrictEqual(effect.binding, binding) ||
    typeof effect.fence !== 'string' ||
    !hex64.test(effect.fence) ||
    !positive(effect.recordedAt) ||
    effect.recordedAt > now ||
    !(
      (effect.kind === 'accepted' &&
        effect.checks === 'passed' &&
        (binding.profileId === 'bounded-engineering-v1'
          ? checkerId === 'code-effect' && effect.delivery === 'verified'
          : ['verified', 'not-required'].includes(effect.delivery)) &&
        positive(effect.reportId)) ||
      (effect.kind === 'releasable' &&
        effect.checks === 'not-run' &&
        effect.delivery === 'confirmed-no-effect' &&
        (effect.reportId === null || (binding.profileId === 'bounded-docs-review-v1' && positive(effect.reportId))))
    )
  )
    fail();
  return structuredClone(effect);
}

function readOperatorEffect(root) {
  const directory = join(root, 'operator');
  const st = fs.lstatSync(directory);
  if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o7777) !== 0o755) fail();
  let fd;
  try {
    fd = fs.openSync(
      join(directory, 'effect.json'),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const meta = fs.fstatSync(fd);
    if (!meta.isFile() || meta.uid !== 0 || (meta.mode & 0o7777) !== 0o444 || meta.nlink !== 1 || meta.size > 8192)
      fail();
    const bytes = Buffer.alloc(8193);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== meta.size || length > 8192) fail();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function openSupervisedEvidence(admissionId, checkerId) {
  const initial = loadSupervisedEnrollment(admissionId, 'controller');
  if (typeof checkerId !== 'string' || !slug.test(checkerId)) fail();
  function enrollment() {
    const current = loadSupervisedEnrollment(admissionId, 'controller');
    if (!isDeepStrictEqual(current, initial)) fail();
    return current.enrollment;
  }
  function readLaunch() {
    const e = enrollment();
    const frame = readWitnessFrame(admissionId, 'launch.json');
    if (frame === null) return null;
    const result = validateSupervisedLaunch(e, frame);
    enrollment();
    return result;
  }
  const cancelled = () => Boolean(fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false }));
  return Object.freeze({
    // Не передавать как readTrustedLaunch: сохранённый launch не является текущим live-наблюдением.
    readHistoricalLaunch: readLaunch,
    readWitness(binding) {
      const e = enrollment();
      if (cancelled()) return { phase: 'held-cancelled-unconfirmed' };
      const frame = readLaunch();
      const terminal = readWitnessFrame(admissionId, 'terminal.json');
      if (frame === null || terminal === null) return null;
      const result = validateSupervisedTerminal(e, frame, terminal, binding);
      enrollment();
      if (cancelled()) return { phase: 'held-cancelled-unconfirmed' };
      return result;
    },
    readEffectReceipt(binding) {
      const e = enrollment();
      if (cancelled()) return null;
      const frame = readLaunch();
      if (!frame || !isDeepStrictEqual(supervisedEffectBinding(e, frame), binding)) fail();
      const effect = readOperatorEffect(initial.root);
      if (effect === null) return null;
      const result = validateSupervisedEffect(effect, binding, checkerId);
      enrollment();
      if (cancelled()) return null;
      return result;
    },
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [action, admissionId, checkerId] = process.argv.slice(2);
    if (process.argv.length !== 5 || !['launch', 'terminal', 'effect', 'terminal-accepted-history'].includes(action))
      fail();
    const evidence = openSupervisedEvidence(admissionId, checkerId);
    const frame = evidence.readHistoricalLaunch();
    const { enrollment } = loadSupervisedEnrollment(admissionId, 'controller');
    const binding = frame && supervisedEffectBinding(enrollment, frame);
    const result =
      action === 'launch'
        ? frame
        : !binding
          ? null
          : action === 'terminal'
            ? evidence.readWitness(binding)
            : action === 'terminal-accepted-history'
              ? validateSupervisedTerminal(enrollment, frame, readWitnessFrame(admissionId, 'terminal.json'), binding)
              : evidence.readEffectReceipt(binding);
    console.log(JSON.stringify({ historical: true, evidence: result }));
  } catch {
    console.error('Чтение свидетельства удержано: нет подтверждённой области и прав.');
    process.exitCode = 1;
  }
}
