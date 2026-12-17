#!/usr/bin/env node
/**
 * Вспомогательный запуск задачи в изолированном systemd user unit.
 * Читает <attemptDir>/input.json, выполняет команду command [args...] в рабочем
 * ка Attempt (workspaceDir) и пишет результат в output.log.
 *
 * Вызывается systemd-run от имени пользователя ocworker:
 *   node sandbox-runner.mjs <attemptDir>/input.json
 *
 * Не импортирует модули воркера: только встроенные Node, чтобы не тащить
 * зависимости в изолированный unit и не расширять поверхность атаки.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const inputFile = process.argv[2];
if (!inputFile) {
  console.error('sandbox-runner: нужен путь к input.json');
  process.exit(2);
}

let input;
try {
  input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
} catch (e) {
  console.error(`sandbox-runner: не удалось прочитать ${inputFile}: ${e.message}`);
  process.exit(2);
}

const { command, args = [], env = {}, cwd } = input;
if (!command || typeof command !== 'string') {
  console.error('sandbox-runner: input.json должен содержать command');
  process.exit(2);
}

const attemptDir = path.dirname(inputFile);
const logFile = path.join(attemptDir, 'output.log');
const logStream = fs.createWriteStream(logFile, { flags: 'a', mode: 0o600 });

function write(text) {
  logStream.write(text);
  process.stdout.write(text);
  process.stderr.write(text);
}

const start = Date.now();
write(`sandbox-runner: start ${new Date().toISOString()}\n`);
write(`command: ${command} ${args.join(' ')}\n`);
write(`cwd: ${cwd ?? '<default>'}\n`);

const child = spawn(command, args, {
  cwd: cwd || process.cwd(),
  env: { ...process.env, ...env },
  stdio: ['ignore', 'pipe', 'pipe'],
  detached: false,
});

child.stdout.on('data', (d) => write(d.toString('utf8')));
child.stderr.on('data', (d) => write(d.toString('utf8')));

child.on('error', (e) => {
  write(`sandbox-runner: spawn error: ${e.message}\n`);
  logStream.end();
  process.exit(127);
});

child.on('close', (code, signal) => {
  const ms = Date.now() - start;
  if (signal) {
    write(`sandbox-runner: killed by signal ${signal} after ${ms} ms\n`);
    logStream.end();
    process.exit(128 + (signal === 'SIGTERM' ? 15 : 9));
  }
  write(`sandbox-runner: exit code=${code} after ${ms} ms\n`);
  logStream.end();
  process.exit(code === null ? 1 : code);
});
