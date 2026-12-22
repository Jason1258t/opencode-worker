import { once } from 'node:events';
import { Store } from '../store.mjs';
import { openOrdinaryReservations } from '../reconciliation-ordinary.mjs';

// Завершаем отдельный контроллер после расходования разрешения и до терминального запроса.
const [, , path, claim] = process.argv;
const unexpected = () => {
  throw new Error('Неожиданный вызов Pack');
};
await openOrdinaryReservations(
  new Store(path),
  {
    revoke: unexpected,
    readReceipt: unexpected,
    deliver: () => process.exit(73),
    async publishEvidence(_binding, _source, envelope) {
      const reply = once(process, 'message');
      process.send(envelope);
      return (await reply)[0];
    },
  },
  { principal: 'controller-uid-fixture' },
).resume(claim);
