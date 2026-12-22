import { Worker } from './worker.mjs';
import { openOrdinaryReservations } from './reconciliation-ordinary.mjs';

// Только изолированный профиль с одним активным согласованием на контроллер.
// Обычный демон этот класс не создаёт. Секреты не помещаются в конфигурацию Worker.
const profiles = new WeakMap();
export class OrdinaryRecoveryWorker extends Worker {
  bindOrdinaryRecovery(client, { principal, signingKey }) {
    if (profiles.has(this) || !this.tracker) throw Error('Нужен отдельный контроллер с трекером');
    const store = this.store;
    const tracker = this.tracker;
    const reservations = openOrdinaryReservations(store, client, {
      principal,
      signingKey,
      tracker,
      active: () => !this.stopping && this.store === store && this.tracker === tracker,
    });
    profiles.set(this, { store, tracker, reservations });
  }

  async recoverDeliveryIntents() {
    await super.recoverDeliveryIntents();
    const profile = profiles.get(this);
    if (!profile) return;
    const { store, tracker, reservations } = profile;
    this.ordinaryRecovery = { state: 'held' };
    if (this.stopping || this.store !== store || this.tracker !== tracker || store.paused()) return;
    const pending = reservations.pending();
    const fresh = reservations.candidates();
    if (pending.length + fresh.length !== 1) {
      if (!pending.length && !fresh.length) this.ordinaryRecovery = { state: 'idle' };
      return;
    }
    // Новый резерв становится доступен наблюдателю до отправки на следующем тике.
    if (fresh.length) {
      if (await reservations.prepare(fresh[0])) this.ordinaryRecovery = { state: 'prepared' };
      return;
    }
    this.ordinaryRecovery = await reservations.resume(pending[0].binding.start.claimIdentity);
  }
}
