/**
 * Общий подбор модели для worker с учётом обоих провайдеров (NVIDIA и FreeLLMAPI).
 * Модуль без зависимостей — worker ставится копированием папки.
 *
 * Приоритеты при выборе между провайдерами и моделями:
 *   (а) качество — тир модели (S выше A/B/C);
 *   (б) доступность квоты FreeLLMAPI (estimatedRemainingTokens, reserve);
 *   (в) скорость ответа — результат контрольного запроса (durationMs).
 * При равных условиях предпочитается провайдер с доступной квотой и более быстрым ответом.
 */
import { modelTiers, TIER_ORDER, tierRank, freellmapiTierAllowed, omnirouteTierAllowed } from './model-tiers.mjs';
import { providerModel as freellmProviderModel } from './freellmapi.mjs';
import { providerModel as nvidiaProviderModel } from './model.mjs';
import { providerModel as omnirouteProviderModel, isChatModel as omnirouteIsChatModel } from './omniroute.mjs';
import { getProvider } from './providers.mjs';

export const PROVIDER_NVIDIA = 'nvidia';
export const PROVIDER_FREELLM = 'freellmapi';
export const PROVIDER_OMNIROUTE = 'omniroute';

/** Провайдер по полному имени модели OpenCode: nvidia/x/y → nvidia. */
export function providerOfModel(model) {
  const parts = String(model ?? '').split('/');
  return parts.length > 1 ? parts[0] : '';
}

/** Полное имя модели для провайдера — через реестр адаптеров (контракт #670). */
export function fullModel(provider, id) {
  const prov = getProvider(provider);
  if (prov && typeof prov.opencodeConfig === 'function') {
    const cfg = prov.opencodeConfig(id);
    if (cfg && cfg.models) {
      const key = Object.keys(cfg.models)[0];
      if (key) return `${provider}/${key}`;
    }
  }
  if (provider === PROVIDER_OMNIROUTE) return omnirouteProviderModel(id);
  return provider === PROVIDER_FREELLM ? freellmProviderModel(id) : nvidiaProviderModel(id);
}

/** Адаптер провайдера из реестра по id (контракт #670) или null. */
export function getProviderAdapter(providerId) {
  return getProvider(providerId) ?? null;
}

/** Кандидат модели: идентификатор каталога, провайдер, тир, полное имя, длительность_control, квота.
 * gatewayId — шлюз (подпровайдер), через который идёт модель; gatewayAvailable — шлюз доступен и у него есть квота.
 */
/** @typedef {object} ModelCandidate
 * @property {string} id
 * @property {string} provider
 * @property {string} tier
 * @property {string} fullModel
 * @property {number} [durationMs]
 * @property {boolean} [quotaOk]
 * @property {string} [gatewayId]
 * @property {boolean} [gatewayAvailable]
 */

/** Шлюз модели у провайдера FreeLLMAPI: по списку шлюзов провайдера строит карта модель → шлюз. */
function gatewayByModel(providers) {
  const map = new Map();
  for (const prov of providers ?? []) {
    if (prov.name !== PROVIDER_FREELLM) continue;
    const gateways = Array.isArray(prov.gateways) ? prov.gateways : [];
    for (const g of gateways) {
      const available = Boolean(g.available) && Boolean(g.quotaPoolId);
      for (const m of g.models ?? []) {
        if (!map.has(m)) map.set(m, { gatewayId: g.id, gatewayAvailable: available });
      }
    }
  }
  return map;
}

/** Ранжировать кандидатов по приоритетам: качество (тир) → квота FreeLLMAPI → скорость (durationMs).
 * Шлюз FreeLLMAPI, который недоступен или исчерпал квоту, откладывает модель за доступные аналоги того же тира.
 * Возвращает лучшего кандидата или null.
 */
export function pickBest(candidates) {
  if (!candidates || !candidates.length) return null;
  const scored = candidates.map((c) => {
    const freellmPenalty =
      c.provider === PROVIDER_FREELLM ? (c.quotaOk === false || c.gatewayAvailable === false ? 50000 : 0) : 0;
    return {
      ...c,
      score: tierRank(c.tier) * 10000 + freellmPenalty + (typeof c.durationMs === 'number' ? c.durationMs / 100 : 0),
    };
  });
  scored.sort((a, b) => a.score - b.score || (a.durationMs ?? 0) - (b.durationMs ?? 0));
  return scored[0];
}

/** Собрать кандидатов для заданного тира от всех доступных провайдеров.
 *
 * @param {object} params
 * @param {string} params.requested — запрашиваемый тир (S, A, B, C)
 * @param {Array} params.providers — [{ name, catalog: string[], tier: 'A'|'B'|'C'|null, enabled, ready, key, gateways }]
 *   tier — тир слота FreeLLMAPI (A/B/C), для NVIDIA — null (все тиры из modelTiers)
 *   gateways — шлюзы FreeLLMAPI (для NVIDIA игнорируются)
 * @returns {Array<ModelCandidate>} кандидаты: [{ id, provider, tier, fullModel, gatewayId, gatewayAvailable }]
 */
export function tierCandidatesMulti({ requested, providers } = {}) {
  if (!TIER_ORDER.includes(requested)) throw new Error('modelTier: S, A, B или C');
  const result = [];
  const gwByModel = gatewayByModel(providers);
  for (const prov of providers ?? []) {
    const name = prov.name;
    const catalog = Array.isArray(prov.catalog) ? prov.catalog : [];
    const tier = prov.tier; // null для NVIDIA (все тиры), 'A'|'B'|'C' для FreeLLMAPI
    let ids;
    if (name === PROVIDER_FREELLM) {
      // FreeLLMAPI — только свой тир слота, только A/B/C, не S.
      if (!freellmapiTierAllowed(requested) || requested !== tier) continue;
      ids = modelTiers[requested] ?? [];
    } else if (name === PROVIDER_OMNIROUTE) {
      // OmniRoute — модели из своего живого каталога, тир слота omnirouteModelTier (A/B/C, не S).
      // Модель добавляет хозяин: OmniRoute не подмешивается в статический тирлист modelTiers.
      if (!omnirouteTierAllowed(requested) || requested !== tier) continue;
      ids = catalog.filter(omnirouteIsChatModel);
    } else {
      ids = modelTiers[requested] ?? [];
    }
    for (const id of ids) {
      if (!catalog.includes(id)) continue;
      const gw = gwByModel.get(id);
      result.push({
        id,
        provider: name,
        tier: requested,
        fullModel: fullModel(name, id),
        gatewayId: gw ? gw.gatewayId : '',
        gatewayAvailable: gw ? gw.gatewayAvailable : true,
      });
    }
  }
  return result;
}

/** Подбор лучшей модели для тира из кандидатов с результатами контрольных запросов.
 *
 * @param {object} params
 * @param {string} params.requested — запрашиваемый тир
 * @param {Array} params.candidates — [{ id, provider, tier, fullModel, durationMs, quotaOk }]
 * @returns {ModelCandidate | null} лучший кандидат или null
 */
export function pickBestForTier({ requested, candidates } = {}) {
  const applicable = candidates.filter((c) => c.tier === requested);
  return pickBest(applicable);
}
