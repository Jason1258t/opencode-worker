/**
 * Абстрактный интерфейс dev-трекера для OpenCode Worker.
 *
 * TrackerClient задаёт контракт, которым пользуются worker.mjs, serve.mjs и runner.mjs.
 * Конкретная реализация (например, адаптер над HTTP API tfc-plans) подставляется через
 * сервис locate в serve.mjs. Конструктор принимает { enabled = false } — если трекер не
 * настроен,.enabled = false и все методы возвращают заглушки без сети.
 */
export class TrackerClient {
  constructor({ enabled = false } = {}) {
    this.enabled = Boolean(enabled);
    this.url = null;
    this.siteUrl = null;
  }

  /** Задачи в статусе queued в порядке очереди (queued_at) — то, что воркер забирает */
  async queued() {
    return [];
  }

  /** Подготовить цепочку; адаптер без capability отказывает явно. */
  async prepareDependencies(_devId, _options = {}) {
    throw new Error('Трекер не поддерживает подготовку зависимостей');
  }

  /** Создать dev-задачу в трекере: title, body, kind, area, status, priority, assignee, branch, note, by */
  async create(_devTask) {
    return null;
  }

  /** Поставить задачу в очередь воркера; уже queued — без изменений */
  async queue(_devId, _note) {
    return null;
  }

  /** Завершить dev-задачу с отчётом: report обязателен, status done|dropped, takeover */
  async finish(_devId, _report, _options = {}) {
    return null;
  }

  /**
   * Вернуть задачу в общий список: из queued — todo без исполнителя; из doing под этим же воркером —
   * тоже todo.
   */
  async release(_devId, _note, { unlessQueuedAfter = 0 } = {}) {
    return null;
  }

  /** Запись в журнал задачи без смены статуса */
  async note(_devId, _text) {
    return null;
  }

  /** Взять задачу в работу: статус doing, исполнитель, ветка */
  async start(_devId, _branch, _note) {
    return null;
  }

  /** Требуется ли публикация снимка именно в этот трекер для допуска к запуску. */
  requiresAdmissionSnapshot(_config) {
    return false;
  }

  /** Опубликовать живой снимок воркера */
  async publish(_snapshot) {
    return null;
  }

  /**
   * SSE-канал сервера (GET /dev/<endpoint>).
   * onEvent(name, data) — каждое событие; сигнал signal прерывает соединение.
   */
  async stream(_endpoint, _onEvent, _signal) {
    return null;
  }

  /**
   * Текст задачи очереди из карточки трекера — тем же видом, что и ручная постановка.
   * Статический метод: не нужна instancia трекера.
   */
  static taskText(task, siteUrl) {
    return `Dev-задача #${task.id} «${task.title}» — dev_get id=${task.id} — ${siteUrl}?task=${task.id}`;
  }
}
