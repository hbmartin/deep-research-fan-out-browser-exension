import type { readDiagnostics } from './diagnostics';
import type { LaunchCheckResult, LaunchStep } from './launch-trace';
import type { CaptureJob, CapturedResearchTrail, DomCitation, ProviderId, ProviderRunStatus, ProviderSubmission, Run, RunId } from './types';

export interface CurrentResponseSnapshot {
  provider: ProviderId;
  pageUrl: string;
  activeRunId?: RunId;
  conversationKey?: string;
  domMarkdown: string;
  domCitations: DomCitation[];
  sourceWarnings?: string[];
  /** The latest research card holds the current response. Without a token, its script did not answer. */
  reportFrame?: { token?: string };
}

export type RuntimeErrorCode = 'provider_terminal' | 'invalid_transition' | 'run_not_found'
  | 'conversation_mismatch' | 'capture_review_required';
export type ContentStateReason = 'research_timeout' | 'provider_navigation'
  | 'submission_attempted' | 'submission_confirmed' | 'fresh_run_required' | 'gemini_report_ambiguous';

export const GEMINI_REPORT_ATTENTION = 'Gemini’s full report could not be verified. Open the provider tab and select the intended report.';

export interface ProviderSnapshot {
  status: ProviderRunStatus;
  submittedAt?: number;
  submission?: ProviderSubmission;
  researchTimedOutAt?: number;
  conversationKey?: string;
  geminiReportAwaiting?: string;
}

export type RuntimeRequest =
  | { type: 'runs:list' }
  | { type: 'run:start'; query: string; windowId?: number }
  | { type: 'run:rerun'; runId: RunId }
  | { type: 'run:end'; runId: RunId }
  | { type: 'provider:end'; runId: RunId; provider: ProviderId }
  | { type: 'provider:focus'; runId: RunId; provider: ProviderId }
  | { type: 'provider:copy'; runId: RunId; provider: ProviderId }
  | { type: 'provider:copy-current'; runId: RunId; provider: ProviderId }
  | { type: 'provider:download-current'; runId: RunId; provider: ProviderId }
  | { type: 'provider:save'; runId: RunId; provider: ProviderId; attemptId?: string }
  | { type: 'provider:resolve-save'; runId: RunId; provider: ProviderId; attemptId: string; action: 'confirm' | 'dismiss' | 'copy' }
  | { type: 'diagnostics:read' | 'diagnostics:clear' }
  | { type: 'diagnostics:check-launch'; provider: ProviderId; useExistingDraft?: boolean }
  | { type: 'provider:retry-capture'; runId: RunId; provider: ProviderId }
  | { type: 'provider:copy-retained-job'; runId: RunId; provider: ProviderId }
  | { type: 'provider:discard-blocked-job'; runId: RunId; provider: ProviderId }
  | { type: 'content:hello'; provider: ProviderId; url: string }
  | { type: 'chatgpt:check-plan-start' }
  | { type: 'chatgpt:check-plan-report' }
  | { type: 'chatgpt:completed-plan-report'; title: string; domMarkdown: string; domCitations: DomCitation[]; sourceWarnings?: string[] }
  | { type: 'content:launch-trace'; runId: RunId; provider: ProviderId; steps: LaunchStep[] }
  | { type: 'content:state'; runId: RunId; provider: ProviderId; status: ProviderRunStatus; detail?: string; submittedAt?: number; reason?: ContentStateReason; conversationKey?: string; grokExpert?: boolean; geminiReportAwaiting?: string }
  | { type: 'content:capture'; runId: RunId; provider: ProviderId; conversationKey?: string; domMarkdown: string; domCitations: DomCitation[]; researchTrail?: CapturedResearchTrail; title?: string; copyControlObserved?: boolean; domOnly?: boolean; sourceWarnings?: string[] }
  | { type: 'capture:clipboard-read'; requestId: string }
  | { type: 'capture:clipboard-write'; requestId: string; text: string }
  | { type: 'download:blob-create'; requestId: string; text: string }
  | { type: 'download:blob-revoke'; requestId: string; url: string }
  | { type: 'capture:offscreen-result'; requestId: string; ok: boolean; text?: string; error?: string };

export type RuntimeResponse =
  | { ok: true; diagnostics?: Awaited<ReturnType<typeof readDiagnostics>>; launchCheck?: LaunchCheckResult & { checkId: string; tabId?: number }; chatgptPlan?: 'start' | 'waiting' | 'denied'; chatgptReport?: 'ready' | 'accepted' | 'waiting' | 'denied'; runs?: Run[]; run?: Run; job?: CaptureJob; providerState?: ProviderSnapshot }
  | { ok: false; error: string; code?: RuntimeErrorCode; providerState?: ProviderSnapshot };

export type BackgroundEvent = { type: 'runs:changed'; runs: Run[] } | {
  type: 'content:start';
  runId: RunId;
  provider: ProviderId;
  query: string;
  appendString: string;
  /** The stored query, which can include an instruction that setup added. */
  submittedQuery?: string;
  geminiAutoApprove: boolean;
  completionDebounceMs: number;
  resumeOnly: boolean;
  awaitLaunch?: boolean;
  launchDeadline?: number;
  status: ProviderRunStatus;
  submittedAt?: number;
  submission?: ProviderSubmission;
  researchTimedOutAt?: number;
  conversationKey?: string;
  geminiReportAwaiting?: string;
  captureAccepted?: boolean;
} | { type: 'content:ping'; provider: ProviderId }
  | { type: 'content:check-launch'; provider: ProviderId; useExistingDraft?: boolean }
  | { type: 'chatgpt:check-plan-owner'; runId: RunId; conversationKey: string }
  | { type: 'chatgpt:confirm-card'; token: string }
  | { type: 'capture:dom-current'; provider: ProviderId; runId?: RunId; conversationKey?: string }
  | { type: 'chatgpt:read-plan-report'; token: string }
  | { type: 'capture:copy-now'; jobId: string; conversationKey?: string; expiresAt: number }
  | { type: 'content:stop'; runId: RunId };

export async function sendRequest(request: RuntimeRequest): Promise<RuntimeResponse> {
  return browser.runtime.sendMessage(request) as Promise<RuntimeResponse>;
}
