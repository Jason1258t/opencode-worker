import { runSupervisedDocuments } from './ordinary-fixed-unit.mjs';
try {
  if (process.argv.length !== 3) throw Error();
  await runSupervisedDocuments(process.argv[2]);
} catch {
  console.error('Нет подтверждения допуска или результата проверки документов');
  process.exitCode = 78;
}
