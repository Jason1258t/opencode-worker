import { lstatSync } from 'node:fs';
import { readRootMigrationFile, canonicalEngineeringJson, poolSha256 } from '../common/index.mjs';
import { configuredModelRoute } from '../providers/index.mjs';
import { validateEngineeringProjectPolicy } from '../tasks/index.mjs';
import { readProtectedGatewayRegistry } from './gateway-registry.mjs';
import { isDeepStrictEqual as same } from 'node:util';

// Application composition owns gateway access. Control only receives the
// exact policy verdict, never a secret or arbitrary routing callback.
export function currentCandidatePolicy(i) {
  try {
    const current = readProtectedGatewayRegistry();
    if (current.sha256 !== i.registrySha256) return false;
    const policyPath = '/etc/ocw/engineering-project-policy.json';
    if ((lstatSync(policyPath).mode & 0o7777) !== 0o444) return false;
    const policy = validateEngineeringProjectPolicy(JSON.parse(readRootMigrationFile(policyPath, 1048576)));
    if (
      poolSha256(canonicalEngineeringJson(policy)) !== i.policySha256 ||
      policy.registrySha256 !== i.registrySha256 ||
      policy.revision !== i.version
    )
      return false;
    const route = configuredModelRoute(current.registry, i.executorId, i.modelId, Date.now());
    const project = policy.projects.find((p) => p.id === i.project);
    return (
      route.gatewayId === i.gatewayId &&
      route.providerId + '/' + route.upstreamModel === i.model &&
      route.modelId === i.modelId &&
      route.networkProfile === i.networkProfile &&
      route.taskTokenLimit === 15000 &&
      route.freeUntil >= i.expiresAt &&
      project?.repository === i.repository &&
      i.files.every((f) => project.allowedFiles.includes(f)) &&
      same(i.checks, project.checks) &&
      project.routes.some(
        (r) => r.executorId === i.executorId && r.modelId === i.modelId && r.networkProfile === i.networkProfile,
      )
    );
  } catch {
    return false;
  }
}
