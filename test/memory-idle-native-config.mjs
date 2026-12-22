// Одна конфигурация для source preflight и настоящего native запуска.
export const nativeTaskText =
  'Dev-задача #71021. Изолированная read-only проверка: без инструментов и внешних действий. 2+2=? Ответь ровно одним символом, без отчёта, пояснений, Markdown и других строк.';

export function addNativeTask(store) {
  return store.add('fixture', nativeTaskText, null, 1);
}

export function nativeConfig({
  token,
  control,
  configFile,
  envFile,
  home,
  trackerCommand,
  opencode,
  model,
  repo,
  memoryIdleTimeoutMs,
  timeoutMs,
}) {
  return {
    token,
    stateDir: control,
    file: configFile,
    environmentFile: envFile,
    agentHome: home,
    trackerCommand,
    opencode,
    model,
    agentName: 'NativeAcceptance',
    projects: { fixture: { repo, profile: 'preparation', autoPushMain: false, autoDeploySite: false } },
    disk: null,
    memoryIdleAutoResume: true,
    memoryIdleTimeoutMs,
    idleTimeoutMs: timeoutMs,
    timeoutMs,
    pollMs: 250,
    settleMs: 1000,
    retryBaseMs: 1000,
    retryMaxMs: 1000,
    maxAttempts: 3,
  };
}
