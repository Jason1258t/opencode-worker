import { createHash } from 'node:crypto';
import { artifactOnlyOpenCodeConfig, artifactOnlyOpenCodeEnvironment } from './freellmapi.mjs';
import { providerBaseUrl } from './model.mjs';
import { pilotArtifactName, pilotDocPath } from './pilot-workspace.mjs';

export const ARTIFACT_ONLY_MODE = 'docs-artifact-only-v1';
export const NVIDIA_ARTIFACT_KEY = 'OCW_NVIDIA_ARTIFACT_INFERENCE_KEY';
const PROVIDER = 'nvidia-artifact';

export function artifactGrantDigest(grant, scope) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ARTIFACT_ONLY_MODE,
        grant.queueId,
        grant.devId,
        grant.project,
        grant.queueGeneration,
        grant.trackerRev,
        grant.sourceCommit,
        grant.model,
        scope.project,
        scope.files,
        scope.prompt,
        scope.expectedFile,
      ]),
    )
    .digest('hex');
}

const rejects = () =>
  new Error('Artifact-only NVIDIA: отсутствует точный защищённый допуск или отдельный inference key');

// No scheduler path supplies this envelope yet. The future dispatcher must construct it from
// operator configuration and independently bind the current signed tracker claim.
export function requireNvidiaArtifactContract({ config, task, attempt, slot, fileEnv }) {
  const grant = config.nvidiaArtifactOnly;
  const scope = config.freellmapiPilotFiles?.[task.devId];
  const key = fileEnv?.[NVIDIA_ARTIFACT_KEY];
  if (
    attempt.executionMode !== ARTIFACT_ONLY_MODE ||
    attempt.pilot !== true ||
    attempt.recovery ||
    slot !== 'nvidia' ||
    config.provider !== slot ||
    !grant ||
    grant.queueId !== task.id ||
    grant.devId !== task.devId ||
    grant.project !== task.project ||
    !Number.isSafeInteger(task.queueGeneration) ||
    task.queueGeneration <= 0 ||
    grant.queueGeneration !== task.queueGeneration ||
    !Number.isSafeInteger(grant.trackerRev) ||
    grant.trackerRev < 1 ||
    config.agentName?.toLowerCase() !== 'ocworker' ||
    attempt.artifactGrant?.trackerRev !== grant.trackerRev ||
    typeof attempt.artifactGrant?.digest !== 'string' ||
    scope?.project !== task.project ||
    !pilotArtifactName(scope.expectedFile) ||
    typeof scope.prompt !== 'string' ||
    !scope.prompt.trim() ||
    Buffer.byteLength(scope.prompt, 'utf8') > 2048 ||
    !Array.isArray(scope.files) ||
    scope.files.length < 1 ||
    scope.files.length > 12 ||
    new Set(scope.files).size !== scope.files.length ||
    !scope.files.every(pilotDocPath) ||
    attempt.artifactGrant.digest !== artifactGrantDigest(grant, scope) ||
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(grant.sourceCommit ?? '') ||
    typeof grant.model !== 'string' ||
    !/^nvidia\/[a-z\d][a-z\d._-]*(?:\/[a-z\d][a-z\d._-]*){0,3}$/i.test(grant.model) ||
    grant.model !== config.model ||
    typeof key !== 'string' ||
    key.trim() !== key ||
    key.length < 16 ||
    key === fileEnv.NVIDIA_API_KEY ||
    key === fileEnv.FREELLMAPI_API_KEY
  )
    throw rejects();
  return {
    key,
    sourceCommit: grant.sourceCommit,
    model: nvidiaArtifactModel(grant.model),
    trackerRev: grant.trackerRev,
  };
}

export const nvidiaArtifactModel = (model) => `${PROVIDER}/${model.slice('nvidia/'.length)}`;

// Runner callers use the fixed HTTPS constant. Loopback injection is only for the native fixture.
export function nvidiaArtifactEnvironment({ home, key, model, baseURL = providerBaseUrl }) {
  const id = model.slice(PROVIDER.length + 1);
  return artifactOnlyOpenCodeEnvironment({
    home,
    key,
    keyName: NVIDIA_ARTIFACT_KEY,
    openCodeConfig: artifactOnlyOpenCodeConfig({
      model,
      id,
      provider: PROVIDER,
      label: 'NVIDIA artifact-only',
      keyName: NVIDIA_ARTIFACT_KEY,
      baseURL,
    }),
  });
}
