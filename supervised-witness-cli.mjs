#!/usr/bin/env node
import { SupervisedProcessWitness } from './supervised-process-witness.mjs';
const [operation, admissionId, ...extra] = process.argv.slice(2);
if (extra.length || !['launch', 'terminal', 'readback'].includes(operation)) {
  console.error('Использование: supervised-witness-cli.mjs launch|terminal|readback admissionId');
  process.exitCode = 2;
} else {
  try {
    const witness = new SupervisedProcessWitness(admissionId);
    console.log(JSON.stringify(witness[operation === 'launch' ? 'start' : operation]()));
  } catch {
    console.error('Свидетельство не подтверждено');
    process.exitCode = 1;
  }
}
