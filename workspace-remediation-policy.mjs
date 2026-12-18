const prerequisite = 'chromium-screenshot';
const startAction = 'start-protected-screenshot-socket';

export function adviseWorkspaceRemediation(input) {
  const valid = input?.prerequisite === prerequisite;
  const finding =
    valid && ['socket-active', 'socket-inactive', 'socket-missing'].includes(input.finding) ? input.finding : 'unknown';
  const nextAction = {
    'socket-active': 'verify-approved-capture',
    'socket-inactive': startAction,
    'socket-missing': 'request-reviewed-package-install',
    unknown: 'manual-review',
  }[finding];
  return Object.freeze({
    prerequisite: valid ? prerequisite : 'unknown',
    finding,
    nextAction,
    requiresGrant: nextAction === startAction || finding === 'socket-missing',
  });
}

// Trusted controller only. Do not expose this entrypoint, grants, or callbacks to a model.
export function createWorkspaceRemediationGate({ inspect, consumeGrant, startSocket, now = Date.now }) {
  return async ({ grantId, action } = {}) => {
    const deny = () => ({ status: 'denied', prerequisite });
    if (action !== startAction || typeof grantId !== 'string' || !/^[a-f0-9]{32}$/.test(grantId)) return deny();
    try {
      // Adapter provides an atomic, one-shot consumption of authenticated human/admin approval,
      // matched to the exact controller/host and operation out of band.
      const state = await inspect();
      if (state?.finding !== 'socket-inactive' || state?.reviewedRelease !== true) return deny();
      if ((await consumeGrant({ grantId, action: startAction, at: now() })) !== true) return deny();
      const last = await inspect();
      if (last?.finding !== 'socket-inactive' || last?.reviewedRelease !== true) return deny();
      await startSocket(); // Fixed no-args adapter only; absent in default deployments.
      const after = await inspect();
      return {
        status: after?.finding === 'socket-active' && after?.reviewedRelease === true ? 'socket-active' : 'unverified',
        prerequisite,
      };
    } catch {
      return { status: 'unverified', prerequisite };
    }
  };
}
