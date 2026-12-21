// Fixed enrolled read-only witness commands for disposable native CI.
import assert from 'node:assert/strict';
import { IsolatedTerminalWitness } from '../isolated-terminal-witness.mjs';
const [verb, root, controller, runner] = process.argv.slice(2);
const w = new IsolatedTerminalWitness({ root, controllerUid: Number(controller), runnerUid: Number(runner) });
switch (verb) {
  case 'start':
    console.log(JSON.stringify(w.start()));
    break;
  case 'terminal':
    console.log(JSON.stringify(w.terminal()));
    break;
  case 'readback':
    console.log(JSON.stringify(w.readback()));
    break;
  default:
    assert.fail('Unknown fixture operation');
}
