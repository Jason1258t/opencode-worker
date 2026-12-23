import { monitorCall } from './quota-monitor.mjs';
import { randomUUID as telemetryUUID } from 'node:crypto';
/**
 * Зонд скорости моделей (#673): стрим-бенч по каждой разрешённой модели.
 *
 * Прогоняет короткий стрим-запрос фиксированной длины через контракт провайдера,
 * мерит TTFT, decode TPS, end-to-end TPS и полную длительность. Результат —
 * событие телеметрии с origin='probe', kind='probe'. Внешних npm-зависимостей нет.
 *
 * Формулы:
 *   TTFT       = firstGenerated - requestSent (непустой reasoning или content)
 *   first answer = firstContentChunk - requestSent (первый content chunk; для reasoning моделей отдельно)
 *   decode TPS = generatedTokens / (lastChunk - firstToken)  (если известны токены, границы, положительный интервал)
 *   end-to-end TPS = generatedTokens / (end - requestSent)
 *
 * Токены не считаются из chunks — usageSemantics = 'estimated', оценочные значения.
 * Запрос всегда fresh HTTP (без кэша). Квота резервируется до старта. Рабочая попытка не прерывается.
 */

import { readProviderKey, chatUrl, isChatModel } from './model.mjs';
import { getProvider, emitTelemetry } from './providers.mjs';

const PROVIDER_ID = 'nvidia';

/** Оценочный коэффициент символов на токен (без реального токенизатора). */
const CHARS_PER_TOKEN = 4;

/** Путь к чат-эндпоинту провайдера. */
const CHAT_ENDPOINT = chatUrl;

/** Сгенерировать детерминированный идентификатор прогона. */
function probeId(model, runAt) {
  return `probe:${encodeURIComponent(String(model))}:${runAt}`;
}

/** Оценить число токенов по длине текста (без токенизатора — приближённо). */
function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / CHARS_PER_TOKEN));
}

/** Распарсить один SSE-chunk потока NVIDIA-совместимого API. */
function parseSseChunk(text) {
  const content = [];
  const reasoning = [];
  const models = new Set();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]') continue;
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      continue;
    }
    if (typeof data?.model === 'string' && /^[a-zA-Z0-9._:/-]{1,256}$/.test(data.model)) models.add(data.model);
    const choice = data?.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content) content.push(delta.content);
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) reasoning.push(delta.reasoning_content);
  }
  return { content: content.join(''), reasoning: reasoning.join(''), models };
}

export class SpeedProbe {
  constructor({
    config,
    providerAdapter = getProvider,
    emitter = emitTelemetry,
    keyReader = readProviderKey,
    fetcher = globalThis.fetch,
    monotonicNow = () => performance.now(),
    canMeasure = () => false,
    executorId = 'main',
    providerId = PROVIDER_ID,
    manualOptIn = () => config.speedProbeManualOptIn === true,
    selectModel = null,
    endpoint = CHAT_ENDPOINT,
    persistSample = null,
    log = () => {},
  } = {}) {
    this.config = config;
    this.providerAdapter = typeof providerAdapter === 'function' ? providerAdapter : () => null;
    this.emitter = typeof emitter === 'function' ? emitter : () => {};
    this.keyReader = keyReader;
    this.fetcher = fetcher;
    this.monotonicNow = monotonicNow;
    this.canMeasure = canMeasure;
    this.executorId = executorId;
    this.providerId = providerId;
    this.manualOptIn = manualOptIn;
    this.selectModel = selectModel;
    this.endpoint = endpoint;
    this.persistSample = persistSample;
    this.log = typeof log === 'function' ? log : () => {};

    // Учёт дневного бюджета в памяти (сброс каждые 24 ч от запуска).
    this._dailyUsed = 0;
    this._dailyResetAt = Date.now() + this.config.speedProbeTtlMs;
    // Последние результаты по моделям для status().
    this._results = new Map();
    // Номер прогона.
    this._runCount = 0;
  }

  /** Прогон по всем разрешённым моделям. force — ignorе кэш/принудительный запуск. */
  async run({ force = false } = {}) {
    const skipped = (reason) => ({ ran: 0, skipped: 0, tokensUsed: 0, results: [], reason });
    if (!force || !this.manualOptIn()) return skipped('manual-opt-in-required');
    if (this._running || !this.canMeasure()) return skipped('worker-busy');
    this._running = true;
    this._cancellation = new AbortController();
    try {
      return await this._run();
    } finally {
      this._running = false;
      this._cancellation = null;
    }
  }

  cancel() {
    this._cancellation?.abort();
  }

  async _run() {
    const config = this.config;
    if (!config.speedProbeEnabled) {
      this.log('speed-probe: отключён в конфиге');
      return { ran: 0, skipped: 0, tokensUsed: 0, results: [], reason: 'disabled' };
    }
    this.log('speed-probe: ручной запуск');

    // Квота резервируется до старта.
    const budgetCheck = this._checkBudget();
    if (!budgetCheck.ok) {
      this.log(`speed-probe: пропуск — ${budgetCheck.reason}`);
      return { ran: 0, skipped: 1, tokensUsed: 0, results: [], reason: budgetCheck.reason };
    }

    // Список моделей: config.model (одна) или каталог провайдера. Только chat-модели.
    const models = await this._listModels();
    if (!models.length) {
      this.log('speed-probe: нет разрешённых chat-моделей');
      return { ran: 0, skipped: 0, tokensUsed: 0, results: [], reason: 'no-models' };
    }

    const runAt = Date.now();
    this._runCount += 1;
    const runNumber = this._runCount;
    const results = [];
    let tokensUsed = 0;

    // Читаем ключ провайдера один раз на весь прогон.
    let key;
    try {
      key = await this.keyReader({
        opencode: config.opencode,
        home: config.agentHome,
        env: {},
      });
    } catch {
      key = null;
    }
    if (!key) {
      this.log('speed-probe: нет ключа провайдера, все прогоны будут помечены как failed');
    }

    let budgetReserved = 0;
    for (const model of new Set(models)) {
      if (!this.canMeasure() || this._cancellation?.signal.aborted) break;
      // Резервируем максимум выхода до каждого HTTP, в том числе при неизвестном usage или ошибке.
      if (key) {
        const reserve = config.speedProbeMaxOutputTokens;
        if (
          budgetReserved + reserve > config.speedProbeMaxTokens ||
          this._dailyUsed + reserve > config.speedProbeMaxDailyTokens
        )
          break;
        this._dailyUsed += reserve;
        budgetReserved += reserve;
      }
      const result = await this._runModel({ model, key, runAt, runNumber });
      results.push(result);
      if (result.tokens && typeof result.tokens.output === 'number') tokensUsed += result.tokens.output;
      // Не ломаем цикл из-за одной модели.
    }

    const summary = {
      ran: results.filter((r) => r.outcome === 'completed').length,
      skipped: results.filter((r) => r.outcome === 'skipped').length,
      tokensUsed,
      results,
    };
    this.log(`speed-probe: прогон #${runNumber} завершён, models=${results.length}, tokens=${tokensUsed}`);
    return summary;
  }

  /** Свежие показатели по моделям (последние результаты, дата замера, n, TTL). */
  status() {
    const now = Date.now();
    const models = [];
    for (const [model, result] of this._results) {
      const age = now - (result.runAt ?? 0);
      models.push({
        model,
        provider: this.providerId,
        executorId: this.executorId,
        actualModel: result.actualModel ?? null,
        upstreamGateway: null,
        runAt: result.runAt ?? null,
        n: result.runNumber ?? null,
        ttl: configTtlMs(this.config),
        ageMs: age,
        expired: age > configTtlMs(this.config),
        ttftMs: result.ttftMs ?? null,
        firstAnswerMs: result.firstAnswerMs ?? null,
        decodeTps: result.decodeTps ?? null,
        endToEndTps: result.endToEndTps ?? null,
        durationMs: result.durationMs ?? null,
        outcome: result.outcome ?? null,
        errorClass: result.errorClass ?? null,
      });
    }
    models.sort((a, b) => (b.runAt ?? 0) - (a.runAt ?? 0));
    return {
      enabled: Boolean(this.config.speedProbeEnabled),
      manualOptIn: this.manualOptIn(),
      executorId: this.executorId,
      provider: this.providerId,
      schedule: 'unconfigured',
      intervalMs: this.config.speedProbeIntervalMs,
      maxTokens: this.config.speedProbeMaxTokens,
      maxDailyTokens: this.config.speedProbeMaxDailyTokens,
      dailyUsed: this._dailyUsed,
      budgetAccounting: 'reserved-output-tokens',
      dailyRemaining: Math.max(0, this.config.speedProbeMaxDailyTokens - this._dailyUsed),
      minRuns: this.config.speedProbeMinRuns,
      maxOutputTokens: this.config.speedProbeMaxOutputTokens,
      ttlMs: this.config.speedProbeTtlMs,
      models,
    };
  }

  /** Список разрешённых chat-моделей. */
  async _listModels() {
    const config = this.config;
    if (this.selectModel) {
      const selected = this.selectModel();
      return typeof selected === 'string' && selected.trim() ? [selected] : [];
    }
    if (config.model && String(config.model).trim()) {
      const id = String(config.model).trim();
      return isChatModel(id) ? [id] : [];
    }
    const provider = this.providerAdapter(this.providerId);
    if (!provider || typeof provider.catalog !== 'function') return [];
    let catalog;
    try {
      catalog = await provider.catalog();
    } catch {
      return [];
    }
    const ids = (Array.isArray(catalog) ? catalog : [])
      .map((entry) => (entry && entry.model ? String(entry.model) : String(entry ?? '')))
      .filter(Boolean);
    return ids.filter((id) => isChatModel(id));
  }

  /** Проверка бюджета до старта прогона. */
  _checkBudget() {
    const config = this.config;
    const now = Date.now();
    // Сброс дневного счётчика по TTL.
    if (now >= this._dailyResetAt) {
      this._dailyUsed = 0;
      this._dailyResetAt = now + config.speedProbeTtlMs;
    }
    if (this._dailyUsed >= config.speedProbeMaxDailyTokens) {
      return { ok: false, reason: 'суточный бюджет израсходован' };
    }
    const remaining = config.speedProbeMaxDailyTokens - this._dailyUsed;
    if (config.speedProbeMaxOutputTokens > Math.min(config.speedProbeMaxTokens, remaining)) {
      return { ok: false, reason: 'бюджет прогона превышает остаток суточного' };
    }
    return { ok: true, remaining };
  }

  /** Один прогон по одной модели. */
  async _runModel({ model, key, runAt, runNumber }) {
    const config = this.config;
    const maxOutput = config.speedProbeMaxOutputTokens;
    const prompt = `Напиши обзор на тему «ТерраФирмаКрафт: обзор мода», примерно ${maxOutput} токенов.`;
    const inputTokensEst = estimateTokens(prompt);

    const requestSent = this.monotonicNow();
    let firstToken = null;
    let firstReasoning = null;
    let firstContent = null;
    let lastGenerated = null;
    let end = null;
    let content = '';
    let reasoning = '';
    const observedModels = new Set();
    let errorClass = null;
    let errorMessage = null;
    let httpStatus = null;
    let physicalCallId = null;
    let observation;

    if (!key) {
      errorClass = 'auth';
      errorMessage = 'нет ключа провайдера';
    }

    let response;
    if (!errorClass) {
      try {
        const timeout = AbortSignal.timeout(Math.max(100, Math.min(20_000, config.modelControlTimeoutMs ?? 20_000)));
        const signal = this._cancellation ? AbortSignal.any([timeout, this._cancellation.signal]) : timeout;
        physicalCallId = telemetryUUID();
        observation = monitorCall(this.providerId, model, 'speed', 'benchmark', undefined, {
          logicalRequestId: physicalCallId,
          retryIndex: 0,
        });
        physicalCallId = observation?.id ?? physicalCallId;
        response = await this.fetcher(this.endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: maxOutput,
            temperature: 0,
            stream: true,
          }),
          signal,
        });
        observation?.headers(response);
        httpStatus = response.status ?? null;
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          observation?.failure({ name: 'AbortError' });
          errorClass =
            httpStatus === 401 || httpStatus === 403
              ? 'auth'
              : httpStatus === 429
                ? 'rate-limited'
                : httpStatus >= 500
                  ? 'upstream'
                  : 'http';
          errorMessage = errorClass;
        }
      } catch (e) {
        observation?.failure(e);
        errorClass = e?.name === 'TimeoutError' ? 'timeout' : e?.name === 'AbortError' ? 'aborted' : 'network';
        errorMessage = errorClass;
      }
    }

    if (!errorClass && response) {
      try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            observation?.finish(response);
            break;
          }
          observation?.chunk(value);
          const now = this.monotonicNow();
          buffer += decoder.decode(value, { stream: true });
          // Обрабатываем完整ные SSE-строки.
          const parts = buffer.split('\n');
          buffer = parts.pop() ?? '';
          for (const part of parts) {
            const parsed = parseSseChunk(part);
            for (const id of parsed.models) observedModels.add(id);
            if (parsed.content || parsed.reasoning) {
              firstToken ??= now;
              lastGenerated = now;
            }
            if (parsed.content) {
              if (firstContent === null) firstContent = now;
              content += parsed.content;
            }
            if (parsed.reasoning) {
              if (firstReasoning === null) firstReasoning = now;
              reasoning += parsed.reasoning;
            }
          }
        }
        // Остаток буфера.
        if (buffer.trim()) {
          const parsed = parseSseChunk(buffer);
          for (const id of parsed.models) observedModels.add(id);
          if (parsed.content || parsed.reasoning) {
            const now = this.monotonicNow();
            firstToken ??= now;
            lastGenerated = now;
            if (parsed.content) firstContent ??= now;
            if (parsed.reasoning) firstReasoning ??= now;
          }
          content += parsed.content;
          reasoning += parsed.reasoning;
        }
      } catch (e) {
        observation?.failure(e);
        errorClass = e?.name === 'TimeoutError' ? 'timeout' : e?.name === 'AbortError' ? 'aborted' : 'stream';
        errorMessage = errorClass;
      } finally {
        end = this.monotonicNow();
      }
    }

    if (end === null) end = this.monotonicNow();
    if (!errorClass && firstToken === null) {
      errorClass = 'empty-stream';
      errorMessage = errorClass;
    }
    const durationMs = Math.round(end - requestSent);
    const ttftMs = firstToken !== null ? Math.round(firstToken - requestSent) : null;
    const firstAnswerMs = firstContent !== null ? Math.round(firstContent - requestSent) : null;
    const generatedTokensEst = estimateTokens(content) + estimateTokens(reasoning);
    const decodeIntervalMs = firstToken !== null && lastGenerated !== null ? lastGenerated - firstToken : 0;
    const endToEndIntervalMs = end - requestSent;
    const decodeTps =
      !errorClass && generatedTokensEst > 0 && decodeIntervalMs > 0
        ? generatedTokensEst / (decodeIntervalMs / 1000)
        : null;
    const endToEndTps =
      !errorClass && generatedTokensEst > 0 && endToEndIntervalMs > 0
        ? generatedTokensEst / (endToEndIntervalMs / 1000)
        : null;

    const outcome = errorClass ? 'failed' : 'completed';
    const sampleId = telemetryUUID();
    const event = {
      id: probeId(this.providerId + ':' + model, runAt) + ':' + telemetryUUID(),
      at: runAt,
      kind: 'probe',
      key: `${this.providerId}::${model}`,
      executor: this.executorId,
      provider: this.providerId,
      devId: null,
      attempt: null,
      session: `probe:${model}:${runAt}`,
      role: 'ведущий',
      origin: 'probe',
      project: '',
      taskId: null,
      taskRevision: null,
      attemptId: null,
      logicalRequestId: probeId(model, runAt),
      physicalCallId,
      retryIndex: 0,
      model,
      subprovider: '',
      endpoint: this.endpoint,
      outcome,
      errorClass: errorClass ?? null,
      error: errorClass ? { class: errorClass, status: httpStatus } : null,
      tokens: {
        input: inputTokensEst,
        output: generatedTokensEst,
        reasoning: estimateTokens(reasoning),
        cacheRead: 0,
        cacheWrite: 0,
      },
      usageSemantics: 'estimated',
      reportedEstimated: 'estimated',
      tokenizerId: null,
      durationMs,
      ttftMs,
      firstAnswerMs,
      decodeTps: decodeTps ?? null,
      endToEndTps: endToEndTps ?? null,
      chunks: null,
      n: runNumber,
      ttl: config.speedProbeTtlMs,
      budget: {
        maxTokens: config.speedProbeMaxTokens,
        maxDailyTokens: config.speedProbeMaxDailyTokens,
        remaining: Math.max(0, config.speedProbeMaxDailyTokens - this._dailyUsed),
      },
      workload: 'speed-probe',
      context: 'worker',
      concurrency: 1,
    };

    // Эмитируем событие в коллектор (не бросаем ошибки при сбое подписчика).
    try {
      this.emitter(event);
    } catch {
      // Подписчик не должен ломать зонд.
    }

    const result = {
      sampleId,
      physicalCallId,
      model,
      provider: this.providerId,
      executorId: this.executorId,
      actualModel: observedModels.size === 1 ? [...observedModels][0] : null,
      upstreamGateway: null, // профиль и endpoint известны, upstream не подтверждён транспортом
      runAt,
      runNumber,
      outcome,
      errorClass: errorClass ?? null,
      errorMessage,
      httpStatus,
      durationMs,
      ttftMs,
      firstAnswerMs,
      decodeTps: decodeTps ?? null,
      endToEndTps: endToEndTps ?? null,
      tokens: event.tokens,
      usageSemantics: 'estimated',
    };
    if (this.persistSample) {
      try {
        this.persistSample(result);
        result.persisted = true;
      } catch {
        result.persisted = false;
        this.log('speed-probe sample persistence failed');
      }
    }
    this._results.set(model, result);
    return result;
  }
}

function configTtlMs(config) {
  return config && Number.isFinite(config.speedProbeTtlMs) ? config.speedProbeTtlMs : 86400000;
}
