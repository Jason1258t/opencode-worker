import { once } from 'node:events';
import { Store } from '../store.mjs';
import { openOrdinaryReservations } from '../reconciliation-ordinary.mjs';

// Завершаем отдельный контроллер после расходования разрешения и до первого сетевого запроса.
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
  },
  {
    principal: 'controller-uid-fixture',
    async publishController(envelope) {
      const reply = once(process, 'message');
      process.send(envelope);
      return (await reply)[0];
    },
  },
).resume(claim);
