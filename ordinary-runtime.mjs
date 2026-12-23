import { ordinaryTaskService } from './ordinary-task-service.mjs';
import { ordinaryContract } from './ordinary-execution.mjs';
import { createTfcPlansTracker } from './tracker-tfc-plans.mjs';
import { claimOrdinaryBrief } from './ordinary-tracker-admission.mjs';
import { executeOrdinaryBrief, ordinaryWorkspace } from './ordinary-execute.mjs';

export { ordinaryWorkspace, verifyOrdinaryEdits } from './ordinary-execute.mjs';

// Compatibility lane: this wrapper stays on the existing runner. The
// standalone executor and claim now have separate capability inputs.
export async function runOrdinaryCode({
  config,
  project,
  task,
  attempt,
  slot,
  fileEnv,
  onEvent,
  onUsage,
  onStart,
  redact,
}) {
  const key = fileEnv.FREELLMAPI_API_KEY;
  const profile = ordinaryContract({ config, project, task, attempt, slot, key });
  const snapshot = await ordinaryWorkspace({ project, attempt, profile });
  let admission;
  if (config.ordinaryTaskService || attempt.ordinaryAdmission.claimIdentity) {
    const { taskService, ref } = ordinaryTaskService(config, fileEnv);
    admission = { taskService, taskRef: ref(task.devId), claimIdentity: attempt.ordinaryAdmission.claimIdentity };
  } else
    admission = {
      tracker: createTfcPlansTracker({
        url: fileEnv.TFC_PACK_URL,
        token: fileEnv.TFC_PACK_TOKEN,
        agentName: config.agentName,
      }),
    };
  const brief = await claimOrdinaryBrief({ ...admission, task, attempt, profile });
  const execution = {
    opencode: config.opencode,
    model: config.model,
    freellmapiUrl: config.freellmapiUrl,
    childIdleTimeoutMs: config.childIdleTimeoutMs,
    passiveQuotaJournal: config.passiveQuotaJournal === true,
  };
  return executeOrdinaryBrief({
    config: execution,
    profile,
    snapshot,
    attemptDir: attempt.dir,
    key,
    brief,
    onEvent,
    onUsage,
    onStart,
    redact,
  });
}
