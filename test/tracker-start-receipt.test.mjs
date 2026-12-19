import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileTrackerStart } from '../tracker-start-receipt.mjs';

const expected = {
  devId: 902,
  generation: 6,
  attempt: 6,
  project: 'tfc-scripts',
  holder: 'ocworker',
  queueId: '8fd0bd73-7d65-492f-94b7-e0dd3c8cedbf',
  claimIdentity: 'a1b29b52-af89-4ce8-8172-1c013ceaf616',
};
const task = { id: 902, project: 'tfc-scripts', queueGeneration: 6, status: 'doing', assignee: 'ocworker', rev: 77 };
const startReceipt = { ...expected, schema: 1, state: 'current', committedRev: 77 };
test('only authenticated exact current receipt can continue the same process', () => {
  assert.deepEqual(reconcileTrackerStart({ expected, response: { task, startReceipt } }), {
    action: 'continue-exact-attempt',
    committedRev: 77,
  });
  for (const patch of [{ attempt: 5 }, { generation: 5 }, { claimIdentity: expected.queueId }, { state: 'superseded' }])
    assert.equal(
      reconcileTrackerStart({ expected, response: { task, startReceipt: { ...startReceipt, ...patch } } }).action,
      'hold',
    );
  for (const patch of [{ status: 'queued' }, { rev: 78 }, { assignee: 'Other' }, { project: 'wrong' }])
    assert.equal(
      reconcileTrackerStart({ expected, response: { task: { ...task, ...patch }, startReceipt } }).action,
      'hold',
    );
});
test('legacy queued or doing and lease or prose cannot prove exact /start', () => {
  for (const status of ['queued', 'doing'])
    assert.equal(
      reconcileTrackerStart({
        expected,
        response: {
          task: { ...task, status, claimId: expected.claimIdentity },
          notes: [{ text: 'exact-looking note' }],
        },
      }).reason,
      'no-exact-receipt',
    );
});
