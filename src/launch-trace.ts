export const LAUNCH_CHECK_QUERY = 'Compare two ways to reduce food waste at home.\nSummarize the evidence.';
export const LAUNCH_CHECK_TIMEOUT_MS = 35_000;

export const LAUNCH_STAGES = [
  'attachment', 'composer', 'modeEntry', 'modePrerequisite', 'modeSubmenu', 'modeOption', 'modeConfirmed', 'draft', 'submitButton', 'result',
] as const;
export const LAUNCH_OUTCOMES = [
  'found', 'missing', 'opened', 'selected', 'confirmed', 'cleared', 'matched', 'unchanged', 'changed', 'handled',
  'unavailable', 'draft_present', 'login_required', 'quota_exhausted', 'blocked', 'ready_to_send', 'dry_run_ready', 'submitted',
  'unconfirmed', 'timed_out', 'failed', 'stopped',
] as const;
export const INSERTION_METHODS = ['existing', 'textarea', 'selection', 'paste', 'native'] as const;

export type InsertionMethod = (typeof INSERTION_METHODS)[number];
export type DraftOutcome = 'matched' | 'unchanged' | 'changed' | 'handled' | 'unavailable';

export interface LaunchStep {
  stage: (typeof LAUNCH_STAGES)[number];
  outcome: (typeof LAUNCH_OUTCOMES)[number];
  selectorIndex?: number;
  insertion?: InsertionMethod;
  elapsedMs?: number;
}

export type RecordLaunchStep = (step: LaunchStep) => void;

export function collectLaunchSteps() {
  const steps: LaunchStep[] = [];
  const started = performance.now();
  return {
    steps,
    record(step: LaunchStep): void {
      steps.push({ ...step, elapsedMs: Math.round(performance.now() - started) });
    },
  };
}

export interface LaunchCheckResult {
  ready: boolean;
  detail: string;
}
