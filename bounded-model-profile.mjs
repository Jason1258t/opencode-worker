import { ENGINEERING_PROFILE, SYBIL_MODELS } from './src/common/index.mjs';
import { pilotOpenCodeEnvironment } from './freellmapi.mjs';
import { BOUNDED_DOCS_PROFILE, validateBoundedFreellmapiRoutes } from './ordinary-execution.mjs';

const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const reject = () => {
  throw Error('Неверный ограниченный model bridge');
};

// Адрес создаётся existing model.sock bridge внутри private runner network.
// Это проверка формы, не доказательство root enrollment или upstream eligibility.
export function boundedBridgeURL(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    reject();
  }
  if (
    typeof value !== 'string' ||
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    reject();
  return url.origin;
}

export function boundedUnitExecutionConfig(descriptor, bridge) {
  if (
    !exact(descriptor, ['executorId', 'profileId', 'model', 'transport']) ||
    ![BOUNDED_DOCS_PROFILE, ENGINEERING_PROFILE].includes(descriptor.profileId) ||
    (descriptor.profileId === ENGINEERING_PROFILE &&
      (descriptor.transport !== 'opencode' ||
        !(
          descriptor.model?.startsWith('nvidia/') ||
          (descriptor.executorId === 'freellmapi' && SYBIL_MODELS.includes(descriptor.model))
        ))) ||
    !/^[a-z][a-z0-9-]{0,62}$/.test(descriptor.transport ?? '') ||
    typeof descriptor.model !== 'string' ||
    descriptor.model.length > 128
  )
    reject();
  if (!['main', 'freellmapi'].includes(descriptor.executorId)) reject();
  const provider = descriptor.model.split('/')[0];
  if (provider === 'nvidia') {
    if (!/^nvidia\/[a-zA-Z0-9][a-zA-Z0-9_:./-]*$/.test(descriptor.model)) reject();
  } else if (provider === 'sybil') {
    if (
      descriptor.profileId !== ENGINEERING_PROFILE ||
      descriptor.executorId !== 'freellmapi' ||
      !SYBIL_MODELS.includes(descriptor.model)
    )
      reject();
  } else if (provider === 'freellmapi') {
    if (!descriptor.model.startsWith('freellmapi/')) reject();
    validateBoundedFreellmapiRoutes([descriptor.model.slice('freellmapi/'.length)]);
  } else reject();
  const url = boundedBridgeURL(bridge);
  return {
    opencode: '/opt/ocw-bounded-docs/bin/opencode',
    model: descriptor.model,
    freellmapiUrl: url,
    boundedModelBridge: url,
    boundedExecutorProvider: provider,
    ...(descriptor.profileId === ENGINEERING_PROFILE && { boundedProfileId: ENGINEERING_PROFILE }),
    boundedExecutorId: descriptor.executorId,
    childIdleTimeoutMs: 20000,
    passiveQuotaJournal: true,
  };
}

export function boundedOpenCodeEnvironment({ home, config, key }) {
  const provider = config.boundedExecutorProvider;
  const url = boundedBridgeURL(config.boundedModelBridge);
  if (!['nvidia', 'freellmapi', 'sybil'].includes(provider) || !config.model.startsWith(provider + '/')) reject();
  boundedUnitExecutionConfig(
    {
      executorId: config.boundedExecutorId,
      profileId: config.boundedProfileId ?? BOUNDED_DOCS_PROFILE,
      model: config.model,
      transport: 'opencode',
    },
    url,
  );
  const id = config.model.slice(provider.length + 1);
  const env = pilotOpenCodeEnvironment({
    home,
    config: { ...config, model: 'freellmapi/' + id, freellmapiUrl: url },
    key,
  });
  const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
  inline.permission = { '*': 'deny', external_directory: 'deny', read: 'allow', edit: 'allow' };
  if (provider === 'freellmapi') {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(inline);
    return env;
  }
  const entry = inline.provider.freellmapi;
  inline.enabled_providers = [provider];
  inline.model = inline.small_model = config.model;
  const keyName = provider === 'sybil' ? 'SYBIL_API_KEY' : 'NVIDIA_API_KEY';
  inline.provider = { [provider]: { ...entry, name: provider === 'sybil' ? 'Sybil' : 'NVIDIA', env: [keyName] } };
  delete env.FREELLMAPI_API_KEY;
  env[keyName] = key;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(inline);
  return env;
}
