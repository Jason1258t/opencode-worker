// Необязательные public metadata сохраняются без default/нормализации старых scope.
export function taskAuthorityKeys(value) {
  const origin = Object.hasOwn(value, 'taskServiceOrigin'),
    version = Object.hasOwn(value, 'taskServiceStateVersion');
  if (origin !== version) throw Error('Origin и версия TaskService задаются вместе');
  if (!origin) return [];
  const url = new URL(value.taskServiceOrigin);
  if (
    typeof value.taskServiceOrigin !== 'string' ||
    url.protocol !== 'https:' ||
    url.origin !== value.taskServiceOrigin ||
    url.username ||
    url.password ||
    !Number.isSafeInteger(value.taskServiceStateVersion) ||
    value.taskServiceStateVersion < 1
  )
    throw Error('Неверные public metadata TaskService');
  return ['taskServiceOrigin', 'taskServiceStateVersion'];
}
export function requestNoteKeys(value) {
  if (!Object.hasOwn(value, 'note')) return [];
  if (typeof value.note !== 'string' || value.note.length > 2400) throw Error('Неверная audit note');
  return ['note'];
}
