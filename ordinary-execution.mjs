import { monitorCall, observedText } from './quota-monitor.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { pilotArtifactName, pilotDocPath } from './pilot-workspace.mjs';
import { ENGINEERING_PROFILE, validEngineeringFiles, validSybilRoute } from './src/common/index.mjs';
import { projectProfile } from './project-profiles.mjs';

export const LOCAL_CODE_PROFILE = 'ordinary-local-code-v1';
export const BOUNDED_DOCS_PROFILE = 'bounded-docs-review-v1';
export const PUBLIC_DOCS_AREA = 'public-docs-review';
export const isBoundedEngineering = (profile) => profile?.profile === ENGINEERING_PROFILE;
export const isBoundedDocs = (profile) => profile?.profile === BOUNDED_DOCS_PROFILE;
export function qualifiesBoundedDocs(row) {
  return row?.kind === 'docs' && row.area === PUBLIC_DOCS_AREA;
}
export function ordinaryProfileAssessment(profile, existing) {
  if (!profile) return existing;
  if (isBoundedEngineering(profile))
    return {
      ...existing,
      tier: 'B',
      requiresS: false,
      noCloseWatch: true,
      budget: { tokens: [2000, 15000], timeMs: [60000, 300000] },
      reason: 'Ограниченная инженерная правка: только утверждённые публичные исходники.',
    };
  if (!isBoundedDocs(profile)) return { ...existing, noCloseWatch: true };
  return {
    ...existing,
    tier: 'C',
    requiresS: false,
    noCloseWatch: true,
    budget: { tokens: [2000, 15000], timeMs: [60000, 300000] },
    reason: 'Строгий публичный Markdown-обзор: только утверждённые файлы и один локальный артефакт.',
  };
}
export const LOCAL_CODE_TOOLS = Object.freeze(['read', 'edit', 'glob', 'grep']);
const MAX_FILES = 32;
const routeName = /^auto:[a-z0-9][a-z0-9-]{0,19}$/;
const reserved = new Set([
  'auto',
  'smart',
  'fast',
  'cheap',
  'budget',
  'intelligence',
  'speed',
  'active',
  'default',
  'smartest',
  'fastest',
  'cheapest',
  'price',
  'reliable',
  'reliability',
  'balanced',
]);

export function validateBoundedFreellmapiRoutes(routes) {
  if (routes === undefined) return [];
  if (
    !Array.isArray(routes) ||
    routes.length > 16 ||
    new Set(routes).size !== routes.length ||
    routes.some((route) => typeof route !== 'string' || !routeName.test(route) || reserved.has(route.slice(5)))
  )
    throw new Error('boundedFreellmapiRoutes: нужны разные точные защищённые маршруты auto:<profile>');
  return routes;
}

// Only normal tracked source/text files explicitly approved by the operator. Dotfiles,
// deployment workflows, package lifecycle hooks and model config never enter the workspace.
export function ordinarySourcePath(value) {
  return (
    typeof value === 'string' &&
    value.length <= 200 &&
    /^(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/)*[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(?:[cm]?[jt]sx?|css|scss|html|py|go|rs|java|kt|cs|md|mdx)$/.test(
      value,
    ) &&
    !/(?:^|[/.\-_])(?:secret|credential|private|token|key|password|opencode)(?:[/.\-_]|$)/i.test(value)
  );
}

export function validatedOrdinaryProfile(name, project, config) {
  const engineering = project?.ordinaryEngineering;
  if (engineering !== undefined) {
    const p = engineering;
    if (
      !config.ordinaryTaskService?.engineering ||
      project.ordinaryFree !== undefined ||
      !config.strictDirectPanel ||
      !config.nvidiaUnlimitedAdmission ||
      !p ||
      typeof p !== 'object' ||
      Object.keys(p).sort().join(',') !==
        'dataPolicy,devId,expectedRev,files,generation,profile,' +
          (Object.hasOwn(p, 'providerRoute') ? 'providerRoute,' : '') +
          'repository,requiredTools,route,sourceCommit' ||
      (Object.hasOwn(p, 'providerRoute') &&
        (!validSybilRoute(p.providerRoute, 'freellmapi') ||
          !config.sybilFreeAdmission ||
          p.providerRoute.model !== config.sybilFreeAdmission.model ||
          p.providerRoute.transport !== config.sybilFreeAdmission.transport ||
          p.providerRoute.freeUntil !== config.sybilFreeAdmission.freeUntil)) ||
      p.profile !== ENGINEERING_PROFILE ||
      p.route !== null ||
      p.dataPolicy !== 'public-source-and-card' ||
      !['devId', 'generation', 'expectedRev'].every((k) => Number.isSafeInteger(p[k]) && p[k] > 0) ||
      !/^[a-f0-9]{40}$/.test(p.sourceCommit ?? '') ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(p.repository ?? '') ||
      p.repository.includes('..') ||
      p.repository.endsWith('.git') ||
      !validEngineeringFiles(p.files) ||
      !Array.isArray(p.requiredTools) ||
      p.requiredTools.join(',') !== 'read,edit' ||
      config.agentName?.toLowerCase() !== 'ocworker'
    )
      throw Error(`Проект ${name}: несовместимый engineering scope`);
    return p;
  }
  const p = project?.ordinaryFree;
  if (p === undefined) return null;
  const docs = isBoundedDocs(p);
  const direct = docs && p.route === null && !!config.nvidiaUnlimitedAdmission;
  if (
    !p ||
    typeof p !== 'object' ||
    Object.keys(p).sort().join(',') !==
      (docs
        ? 'dataPolicy,expectedFile,files,profile,requiredTools,route,sourceCommit'
        : 'dataPolicy,files,profile,requiredTools,route,sourceCommit') ||
    (!docs && p.profile !== LOCAL_CODE_PROFILE) ||
    (docs &&
      ((!direct &&
        !config.freellmapiModelAllowlist?.includes(p.route) &&
        !validateBoundedFreellmapiRoutes(config.boundedFreellmapiRoutes).includes(p.route)) ||
        !pilotArtifactName(p.expectedFile) ||
        p.requiredTools?.length !== 2 ||
        !p.files?.every?.(
          (file) => pilotDocPath(file) && file.split('/')[0].toLowerCase() !== p.expectedFile.toLowerCase(),
        ))) ||
    p.dataPolicy !== 'public-source-and-card' ||
    !['preparation', 'site', 'worker', 'npm-library'].includes(projectProfile(name, project)) ||
    (!direct && !config.freellmapiEnabled) ||
    config.agentName?.toLowerCase() !== 'ocworker' ||
    (!direct && (typeof p.route !== 'string' || !routeName.test(p.route) || reserved.has(p.route.slice(5)))) ||
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(p.sourceCommit ?? '') ||
    !Array.isArray(p.requiredTools) ||
    !p.requiredTools.includes('read') ||
    !p.requiredTools.includes('edit') ||
    p.requiredTools.some((tool) => !LOCAL_CODE_TOOLS.includes(tool)) ||
    new Set(p.requiredTools).size !== p.requiredTools.length ||
    !Array.isArray(p.files) ||
    p.files.length < 1 ||
    p.files.length > (docs ? 6 : MAX_FILES) ||
    new Set(p.files).size !== p.files.length ||
    !p.files.every(ordinarySourcePath)
  )
    throw new Error(`Проект ${name}: несовместимый защищённый профиль ordinaryFree`);
  return p;
}

export function ordinaryRouteFingerprint(route, key) {
  return createHash('sha256')
    .update(route + '\0' + key)
    .digest('hex');
}

export function ordinaryScopeDigest(project, profile) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        project,
        profile.profile,
        profile.route,
        profile.sourceCommit,
        profile.requiredTools,
        profile.files,
        profile.expectedFile ?? null,
        ...(isBoundedEngineering(profile)
          ? [
              profile.repository,
              profile.devId,
              profile.generation,
              profile.expectedRev,
              ...(profile.providerRoute ? [profile.providerRoute] : []),
            ]
          : []),
      ]),
    )
    .digest('hex');
}

export function ordinaryContract({ config, project, task, attempt, slot, key }) {
  const profile = validatedOrdinaryProfile(task.project, project, config);
  const proof = attempt.ordinaryAdmission;
  if (
    !profile ||
    isBoundedEngineering(profile) ||
    !proof ||
    slot !== 'freellmapi' ||
    attempt.pilot ||
    attempt.recovery ||
    task.recovery ||
    proof.executorId !== slot ||
    proof.profileId !== profile.profile ||
    (isBoundedDocs(profile) && !qualifiesBoundedDocs({ kind: proof.trackerKind, area: proof.trackerArea })) ||
    proof.generation !== task.queueGeneration ||
    !Number.isSafeInteger(proof.generation) ||
    proof.generation < 1 ||
    proof.queueId !== task.id ||
    proof.devId !== task.devId ||
    proof.project !== task.project ||
    !Number.isSafeInteger(proof.trackerRev) ||
    proof.trackerRev < 1 ||
    proof.digest !== ordinaryScopeDigest(task.project, profile) ||
    config.model !== 'freellmapi/' + profile.route ||
    typeof key !== 'string' ||
    key.trim() !== key ||
    key.length < 16 ||
    proof.routeFingerprint !== ordinaryRouteFingerprint(profile.route, key)
  )
    throw new Error('ordinaryFree: отсутствует точный защищённый допуск');
  return profile;
}

export function ordinaryCandidate(profile, task, assignment, legacyPilot) {
  return Boolean(
    profile &&
    !isBoundedEngineering(profile) &&
    (!isBoundedDocs(profile) || qualifiesBoundedDocs({ kind: task.trackerKind, area: task.trackerArea })) &&
    !legacyPilot &&
    !assignment.requiresPilot &&
    ['shared', 'freellmapi'].includes(assignment.executorId) &&
    task.queueGeneration > 0 &&
    !task.blockedReason &&
    !task.trackerQueueHold &&
    !task.cancelRequested &&
    !task.waitNetwork &&
    !task.recovery &&
    !task.attempts?.length,
  );
}

/** Inference-only forced tool-call smoke; never forwards project/task material. */
export async function probeOrdinaryToolRoute({ url, route, key, fetchImpl = fetch }) {
  if (!key || !routeName.test(route) || reserved.has(route.slice(5))) return false;
  let observation;
  try {
    const target = new URL(url);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return false;
    observation = monitorCall('freellmapi', route, 'tool-check', 'probe', undefined, {
      logicalRequestId: randomUUID(),
      retryIndex: 0,
    });
    const r = await fetchImpl(`${url.replace(/\/+$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        model: route,
        messages: [{ role: 'user', content: 'Call local_probe with {"ready":true}.' }],
        max_tokens: 96,
        tools: [
          {
            type: 'function',
            function: {
              name: 'local_probe',
              description: 'Synthetic capability check',
              parameters: { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'] },
            },
          },
        ],
        tool_choice: { type: 'function', function: { name: 'local_probe' } },
      }),
    });
    observation?.headers(r);
    const text = await observedText(r, observation);
    observation?.finish({ status: r.status, headers: r.headers, body: text });
    if (!r.ok) return false;
    const body = JSON.parse(text);
    const tools = body.choices?.[0]?.message?.tool_calls;
    return (
      Array.isArray(tools) &&
      tools.length === 1 &&
      tools[0].function?.name === 'local_probe' &&
      JSON.parse(tools[0].function.arguments).ready === true
    );
  } catch (error) {
    observation?.failure(error);
    return false;
  }
}
