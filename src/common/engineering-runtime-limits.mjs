// A root-authorized engineering admission is capped by its signed lease and
// provider free window in addition to this runtime ceiling. Legacy bounded
// document/pilot contracts retain their original 140s/180s limits.
export const ENGINEERING_TASK_DURATION_MS = 720000;
export const ENGINEERING_UNIT_RUNTIME_SECONDS = 750;
export const ENGINEERING_WITNESS_GRACE_MS = 60000;
export const ENGINEERING_REQUEST_TIMEOUT_MS = 90000;

// Root setting only (never task/card input); zero/invalid values do not fall back.
export function validEngineeringRequestTimeout(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 15000 && value <= 120000);
}
