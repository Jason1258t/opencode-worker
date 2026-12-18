const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEYS = ['devId', 'queueGeneration', 'expectedRevision', 'executorId', 'requestId'];

export function assignmentError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function parseQueueAssignmentPath(pathname) {
  const match = /^\/queue\/([^/]+)\/executor$/.exec(pathname);
  return match && UUID.test(match[1]) ? match[1] : null;
}

export function parseQueueAssignment(input) {
  if (
    !input ||
    Array.isArray(input) ||
    typeof input !== 'object' ||
    Object.keys(input).length !== KEYS.length ||
    !KEYS.every((key) => Object.hasOwn(input, key)) ||
    !Number.isSafeInteger(input.devId) ||
    input.devId < 1 ||
    !Number.isSafeInteger(input.queueGeneration) ||
    input.queueGeneration < 1 ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    !['shared', 'main', 'freellmapi'].includes(input.executorId) ||
    typeof input.requestId !== 'string' ||
    !UUID.test(input.requestId)
  )
    throw assignmentError(400, 'Некорректное назначение исполнителя');
  return Object.fromEntries(KEYS.map((key) => [key, input[key]]));
}

export function queueAssignmentState(task) {
  const assignment = task.queueAssignment;
  if (assignment && assignment.queueGeneration === task.queueGeneration) return assignment;
  return { executorId: 'shared', revision: 0, requiresPilot: false };
}

export function assertQueueAssignmentTask(task, request) {
  if (
    task.devId !== request.devId ||
    task.queueGeneration !== request.queueGeneration ||
    !['pending', 'blocked'].includes(task.status) ||
    task.attempts.length ||
    queueAssignmentState(task).revision !== request.expectedRevision
  )
    throw assignmentError(409, 'Постановка в очередь уже изменилась');
}
