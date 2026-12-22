// Этот клиент запускается с правами worker. Из /status используется только номер эпохи.
// Имена каталогов задаёт владелец при запуске update.sh, демон пути не выбирает.
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { readWorkerJson } from './worker-files.mjs';

async function main() {
  const [, , home, directory, action] = process.argv;
  if (process.getuid() === 0) throw Error('Запрещено от root');
  const config = readWorkerJson(join(home, '.config/ocw/config.json'), 'config.json', home);
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 8 * 1024 * 1024) throw Error('Большой ответ');
  }
  let owner;
  if (action === 'restore') {
    owner = input.slice(0, 32);
    if (input[32] !== '\n') throw Error('Нет привязки');
    input = input.slice(33);
  }
  const status = JSON.parse(input);
  const epoch = status.updatePauseEpoch;
  if (action === 'acquire' && [undefined, false].includes(config.strictDirectPanel) && epoch === undefined)
    return 'legacy';
  if (
    config.strictDirectPanel !== true ||
    !Number.isSafeInteger(epoch) ||
    epoch <= 0 ||
    status.stopping !== false ||
    !['acquire', 'restore'].includes(action)
  )
    throw Error('Нет протокола паузы');
  const dir = lstatSync(directory);
  if (
    config.stateDir !== directory ||
    !dir.isDirectory() ||
    realpathSync(directory) !== resolve(directory) ||
    dir.uid !== process.getuid() ||
    (dir.mode & 0o077) !== 0
  )
    throw Error('Недопустимый каталог');
  const socketPath = join(directory, 'operator-' + epoch + '.sock');
  if (Buffer.byteLength(socketPath) > 103 || !lstatSync(socketPath).isSocket()) throw Error('Нет локального сокета');
  const id = action === 'acquire' ? randomBytes(16).toString('hex') : owner;
  if (!/^[a-f0-9]{32}$/.test(id)) throw Error('Неизвестный владелец');
  const result = await new Promise((accept, reject) => {
    const req = request(
      {
        socketPath,
        path: '/update/' + action,
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(5000),
        headers: { 'X-OCW-Pause-Id': id },
      },
      (res) => {
        let text = '';
        res.on('error', reject);
        res.on('data', (chunk) => {
          text += chunk;
          if (text.length > 256) res.destroy(Error('Большой ответ'));
        });
        res.on('end', () => (res.statusCode === 200 ? accept(text) : reject(Error('Отказ'))));
      },
    );
    req.on('error', reject);
    req.end();
  });
  const reply = JSON.parse(result);
  if (reply.epoch !== epoch) throw Error('Эпоха изменилась');
  if (action === 'acquire' && reply.outcome === 'owned') return id;
  if (action === 'acquire' && reply.outcome === 'preserved') return 'preserved';
  if (action === 'restore' && reply.outcome === 'restored') return 'restored';
  throw Error('Неизвестный ответ');
}

main().then(
  (value) => process.stdout.write(value),
  () => {
    console.error(
      'Нет подтверждения операции с паузой обновления. Автоматическое снятие запрещено, нужна проверка владельцем.',
    );
    process.exitCode = 1;
  },
);
