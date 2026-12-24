import { ADAPTERS, classifyProviderPage, conversationKeysMatch, isProviderUrl, normalizeConversationKey, providerFromUrl, type ProviderPageIdentity } from './adapters';
import { buildArtifact, buildCurrentResponseCopy } from './artifacts';
import { reconcileCitations, tokenContainment, tokenSimilarity } from './citations';
import { CHATGPT_PLAN_MATCH, isChatGptPlanUrl } from './chatgpt-plan';
import { db, queueFailure, acceptCaptureJob, CAPTURE_STORAGE_FAILURE_DETAIL, CaptureJobReviewRequiredError, captureId, captureJobIsEligible, clearCaptureRecovery, commitCaptureJob, deleteJob, discardBlockedCaptureJob, getCapture, getJob, getRedirect, getRun, inspectCaptureJob, inspectCaptureRecovery, isUsableCaptureJobReport, listPausedCaptureJobIds, listRuns, MAX_CAPTURE_ATTEMPTS, nextCaptureJob, normalizeCaptureRecovery, orphanCaptureJob, ORPHAN_JOB_RETENTION_MS, pruneExpiredRedirects, putJob, putRedirect, putRun, scheduleCaptureRecovery, type CaptureJobCursor, type CaptureRecoveryInspection, type CaptureRecoveryNormalization } from './db';
import { NAVIGATION_DEFERRAL_MS } from './durations';
import { grokExpertQuery, LAUNCH_CHECK_TIMEOUT_MS, MAX_LAUNCH_STEPS, MODEL_RESTORE_TIMEOUT_MS, type LaunchCheckResult, type LaunchStep } from './launch-trace';
import { GEMINI_REPORT_ATTENTION, type BackgroundEvent, type ContentStateReason, type CurrentResponseSnapshot, type ProviderSnapshot, type RuntimeErrorCode, type RuntimeRequest, type RuntimeResponse } from './messages';
import { createPlatform, handleOffscreenResponse, sendTabEvent, type BrowserPlatform } from './platform';
import { errorKind, readDiagnostics, trace, traceLaunch } from './diagnostics';
import { createSaveQueue } from './save-queue';
import { loadSettings } from './settings';
import { normalizeResearchTrail } from './sources';
import { canTransition, assertTransition, createDownloadFolder, createReportFolder, deriveRunStatus, isSetupProviderStatus, slugify, submissionState } from './state';
import { ATTENTION_PROVIDER_STATUSES, isTerminalProviderStatus, PROVIDERS, type Capture, type CaptureJob, type DomCitation, type ProviderId, type ProviderRun, type ProviderRunStatus, type Run } from './types';

const ALARM_NAME = 'reconcile-runs';
const COPY_CURRENT_MENU_ID = 'copy-current-research-response';
const DOWNLOAD_CURRENT_MENU_ID = 'download-current-research-response';
const MAX_CONCURRENT_CAPTURE_TASKS = 2;
const COPY_REQUEST_VALID_MS = 4_000;
const COPY_REQUEST_TIMEOUT_MS = 6_000;
let contextMenuRegistrationTail = Promise.resolve();
const clipboardMutationTails = new Map<string, Promise<void>>();
const BROWSER_SESSION_KEY = 'coordinator.browser-session.v1';
let captureScanPromise: Promise<void> | undefined;
let captureScanRequested = false;
let captureSchedulerEpoch = 0;
const activeCaptureTasks = new Map<string, Promise<void>>();
const activeCaptureTaskGenerations = new Map<string, string>();
const activeCaptureTaskControllers = new Map<string, AbortController>();
const pendingCaptureTasks = new Map<string, { target: CaptureTaskTarget; supersede: boolean }>();
/** Jobs whose task threw. Scans skip them until the next reconciliation so they cannot hot-loop. */
const failedCaptureTaskIds = new Set<string>();
/** File saves have no upper bound, so capture slots and reconciliation never wait on these. */
const backgroundSettlements = new Set<Promise<void>>();
let reconcileWorkerRunning = false;
let lastNonRunInteractionAt = 0;
const knownRunTabIds = new Set<number>();
const expectedTabActivations = new Map<number, number>();
const FOREGROUND_LAUNCH_TIMEOUT_MS = 45_000;
const PROVIDER_PAGE_TIMEOUT_MS = 8_000;
const foregroundTails = new Map<string, Promise<void>>();
const foregroundLaunches = new Set<string>();
const runMutationTails = new Map<string, Promise<void>>();
const captureMutationTails = new Map<string, Promise<void>>();
const saves = createSaveQueue(withRunLock, broadcastRuns);
const broadcastTails = new Map<string, Promise<void>>();
let browserSessionIdPromise: Promise<string> | undefined;
let fallbackBrowserSessionId: string | undefined;

class CoordinatorRequestError extends Error {
  constructor(message: string, readonly code: RuntimeErrorCode, readonly providerState?: ProviderSnapshot) {
    super(message);
    this.name = 'CoordinatorRequestError';
  }
}

async function getBrowserSessionId(): Promise<string> {
  browserSessionIdPromise ??= (async () => {
    const session = (browser.storage as unknown as {
      session?: {
        get(key: string): Promise<Record<string, unknown>>;
        set(value: Record<string, unknown>): Promise<void>;
      };
    }).session;
    if (!session) {
      fallbackBrowserSessionId ??= crypto.randomUUID();
      return fallbackBrowserSessionId;
    }
    try {
      const stored = await session.get(BROWSER_SESSION_KEY);
      if (typeof stored[BROWSER_SESSION_KEY] === 'string') return stored[BROWSER_SESSION_KEY];
      const id = crypto.randomUUID();
      await session.set({ [BROWSER_SESSION_KEY]: id });
      return id;
    } catch {
      fallbackBrowserSessionId ??= crypto.randomUUID();
      return fallbackBrowserSessionId;
    }
  })();
  return browserSessionIdPromise;
}

async function serializeByKey<T>(tails: Map<string, Promise<void>>, key: string, operation: () => Promise<T>): Promise<T> {
  const previous = tails.get(key)?.catch(() => undefined) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  tails.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

function withRunLock<T>(runId: string, operation: () => Promise<T>): Promise<T> {
  return serializeByKey(runMutationTails, runId, operation);
}

function withClipboardLock<T>(operation: () => Promise<T>): Promise<T> {
  return serializeByKey(clipboardMutationTails, 'clipboard', operation);
}

async function mutateStoredRun<T>(runId: string, mutation: (run: Run) => T): Promise<{ run: Run; value: T }> {
  return withRunLock(runId, async () => {
    const run = await getRun(runId);
    if (!run) throw new CoordinatorRequestError('Run not found.', 'run_not_found');
    const before = JSON.stringify(run);
    const active = Object.values(run.providerRuns).filter((item) => !isTerminalProviderStatus(item.status));
    const value = mutation(run);
    if (JSON.stringify(run) !== before) {
      const failures = active.filter((item) => isTerminalProviderStatus(item.status) && !item.captureId)
        .map((item) => queueFailure(run, item));
      await putRun(run, failures);
    }
    return { run, value };
  });
}

function providerSnapshot(provider: ProviderRun): ProviderSnapshot {
  return {
    status: provider.status,
    submittedAt: provider.submittedAt,
    submission: provider.submission,
    researchTimedOutAt: provider.researchTimedOutAt,
    conversationKey: normalizeConversationKey(provider.conversationKey, provider.provider),
    geminiReportAwaiting: provider.geminiReportAwaiting,
  };
}

function submissionIsUnverified(provider: ProviderRun): boolean {
  const submission = submissionState(provider);
  return submission !== undefined && submission !== 'confirmed';
}

interface VerifiedContentPage {
  kind: 'entry' | 'conversation' | 'interrupted' | 'detached';
  conversationKey?: string;
}

function verifyContentPage(
  providerRun: ProviderRun,
  sender: Browser.runtime.MessageSender,
  reportedConversationKey?: string,
  navigationMode: 'normal' | 'interrupted' | 'detached' = 'normal',
): VerifiedContentPage {
  if (sender.tab?.id !== providerRun.tabId) {
    throw new CoordinatorRequestError('Provider message came from a different or unavailable tab.', 'conversation_mismatch', providerSnapshot(providerRun));
  }
  const senderUrl = sender.url ?? sender.tab.url;
  if (navigationMode !== 'normal') {
    if (!isProviderUrl(senderUrl, providerRun.provider)) {
      throw new CoordinatorRequestError('Provider navigation message came from outside its provider.', 'conversation_mismatch', providerSnapshot(providerRun));
    }
    const page = senderUrl ? classifyProviderPage(senderUrl, providerRun.provider) : { kind: 'unsupported' } as const;
    if (navigationMode === 'detached' && page.kind === 'conversation') {
      throw new CoordinatorRequestError('Detached provider message came from a conversation page.', 'conversation_mismatch', providerSnapshot(providerRun));
    }
    return { kind: navigationMode };
  }
  const senderPage = senderUrl ? classifyProviderPage(senderUrl, providerRun.provider) : { kind: 'unsupported' } as const;
  const tabPage = sender.tab.url ? classifyProviderPage(sender.tab.url, providerRun.provider) : undefined;
  // Chrome can keep the original document URL in the sender after a same-document redirect.
  const page = sender.frameId === 0 && senderPage.kind === 'entry' && tabPage?.kind === 'conversation'
    && conversationKeysMatch(tabPage.key, reportedConversationKey, providerRun.provider) ? tabPage : senderPage;
  if (page.kind === 'unsupported') {
    throw new CoordinatorRequestError('Provider tab is not showing a supported conversation or entry page.', 'conversation_mismatch', providerSnapshot(providerRun));
  }
  const storedConversationKey = normalizeConversationKey(providerRun.conversationKey, providerRun.provider);
  const reportedKey = normalizeConversationKey(reportedConversationKey, providerRun.provider);
  if ((providerRun.conversationKey !== undefined && storedConversationKey === undefined)
    || (reportedConversationKey !== undefined && reportedKey === undefined)) {
    throw new CoordinatorRequestError('Provider message contains an unrecognized conversation identity.', 'conversation_mismatch', providerSnapshot(providerRun));
  }
  if (page.kind === 'entry') {
    if (providerRun.conversationKey !== undefined || reportedConversationKey !== undefined) {
      throw new CoordinatorRequestError('Provider tab left its verified conversation.', 'conversation_mismatch', providerSnapshot(providerRun));
    }
    return { kind: 'entry' };
  }
  if ((storedConversationKey !== undefined && reportedKey === undefined)
    || (reportedKey !== undefined && !conversationKeysMatch(page.key, reportedKey, providerRun.provider))
    || (storedConversationKey && !conversationKeysMatch(storedConversationKey, page.key, providerRun.provider))) {
    throw new CoordinatorRequestError('Provider tab is showing a different or unverified conversation.', 'conversation_mismatch', providerSnapshot(providerRun));
  }
  return { kind: 'conversation', conversationKey: page.key };
}

function validateProviderTransition(provider: ProviderRun | undefined, status: ProviderRunStatus): asserts provider is ProviderRun {
  if (!provider) throw new CoordinatorRequestError('Provider run not found.', 'run_not_found');
  if (isTerminalProviderStatus(provider.status)) {
    throw new CoordinatorRequestError('Provider run has ended.', 'provider_terminal', providerSnapshot(provider));
  }
  if (!canTransition(provider.status, status)) {
    throw new CoordinatorRequestError(`Invalid provider transition: ${provider.status} -> ${status}`, 'invalid_transition', providerSnapshot(provider));
  }
}

function rememberDetachedSetupPhase(providerRun: ProviderRun): void {
  if (submissionState(providerRun) !== 'pending' || providerRun.detachedSetupStatus) return;
  if (providerRun.status === 'opening' || providerRun.status === 'awaiting_ready' || providerRun.status === 'setting_mode') {
    providerRun.detachedSetupStatus = providerRun.status;
  } else if (providerRun.status === 'submitting') {
    // Setup enters submitting before it has verified the draft and clicked Send.
    providerRun.detachedSetupStatus = 'setting_mode';
  }
}

async function restoreDetachedSetupPhase(runId: string, provider: ProviderId, atEntry: boolean): Promise<Run> {
  return (await mutateStoredRun(runId, (storedRun) => {
    const current = storedRun.providerRuns[provider];
    if (!current || isTerminalProviderStatus(current.status)) return;
    if (atEntry && current.status === 'manual_required' && current.detachedSetupStatus && submissionState(current) === 'pending') {
      const next = current.detachedSetupStatus;
      assertTransition(current.status, next);
      current.status = next;
      current.statusDetail = 'Provider page restored; resuming setup.';
    } else if (current.detachedAt !== undefined) {
      current.statusDetail = current.geminiReportAwaiting ? GEMINI_REPORT_ATTENTION : 'Provider conversation restored; checking progress.';
    }
    current.detachedSetupStatus = undefined;
    current.detachedAt = undefined;
    storedRun.status = deriveRunStatus(storedRun);
  })).run;
}

function serializeCapture<T>(id: string, operation: () => Promise<T>): Promise<T> {
  return serializeByKey(captureMutationTails, id, operation);
}

function withCaptureAndRunLock<T>(
  runId: string,
  provider: ProviderId,
  operation: () => Promise<T>,
): Promise<T> {
  return serializeCapture(captureId(runId, provider), () => withRunLock(runId, operation));
}

function setKnownRunTabs(runs: Run[]): void {
  knownRunTabIds.clear();
  for (const run of runs) for (const providerRun of Object.values(run.providerRuns)) knownRunTabIds.add(providerRun.tabId);
}

async function activateTabInternally(tabId: number): Promise<void> {
  markExpectedTabActivation(tabId);
  await browser.tabs.update(tabId, { active: true });
}

/** Launches and focused copies both need the front tab, so they take turns in each window. */
function withForegroundTurn<T>(windowId: number, operation: () => Promise<T>): Promise<T> {
  return serializeByKey(foregroundTails, String(windowId), operation);
}

/** Call only inside a foreground turn. Puts the previous tab back unless the user has since moved on. */
async function withTabInFront<T>(tabId: number, windowId: number, operation: () => Promise<T>): Promise<T> {
  const [previous] = await browser.tabs.query({ active: true, windowId });
  if (previous?.id === tabId) return operation();
  await activateTabInternally(tabId);
  try {
    return await operation();
  } finally {
    if (previous?.id !== undefined) {
      const [current] = await browser.tabs.query({ active: true, windowId }).catch(() => []);
      if (current?.id === tabId) await activateTabInternally(previous.id).catch(() => undefined);
    }
  }
}

function markExpectedTabActivation(tabId: number, now = Date.now()): number {
  const expiresAt = now + 2000;
  expectedTabActivations.set(tabId, expiresAt);
  setTimeout(() => {
    if (expectedTabActivations.get(tabId) === expiresAt) expectedTabActivations.delete(tabId);
  }, 2000);
  return expiresAt;
}

function recordTabActivation(tabId: number, now = Date.now()): boolean {
  const expectedUntil = expectedTabActivations.get(tabId);
  expectedTabActivations.delete(tabId);
  if (expectedUntil !== undefined && expectedUntil >= now) return false;
  if (knownRunTabIds.has(tabId)) return false;
  lastNonRunInteractionAt = now;
  return true;
}

function errorResponse(error: unknown): RuntimeResponse {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof CoordinatorRequestError ? { code: error.code, providerState: error.providerState } : {}),
  };
}

function composeQuery(query: string, appendString: string): string {
  return appendString.trim() ? `${query}\n${appendString}` : query;
}

async function broadcastRuns(previous?: Run[]): Promise<void> {
  // Load inside the queue so an earlier snapshot can never overwrite a later one.
  return serializeByKey(broadcastTails, 'panel', async () => {
    const runs = await listRuns();
    setKnownRunTabs(runs);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(runs)) {
      await browser.runtime.sendMessage({ type: 'runs:changed', runs }).catch(() => undefined);
    }
    await updateBadge(runs);
  }).catch((error) => trace('panel.failure', {}, error));
}

async function updateBadge(runs: Run[]): Promise<void> {
  const platform = createPlatform();
  const attention = runs.flatMap((run) => Object.values(run.providerRuns)).filter((item) =>
    ATTENTION_PROVIDER_STATUSES.has(item.status) || item.delivery?.state === 'uncertain' || item.delivery?.state === 'failed').length;
  if (attention) return platform.setBadge(String(attention), '#b42318');
  const unread = runs.flatMap((run) => Object.values(run.providerRuns)).filter((providerRun) => providerRun.status === 'complete' && !providerRun.copiedAt).length;
  await platform.setBadge(unread ? String(unread) : '', '#475467');
}

async function injectContentScript(tabId: number, script: 'providers' | 'chatgpt-plan', allFrames = false): Promise<void> {
  const file = `/content-scripts/${script}.js`;
  const extensionBrowser = browser as typeof browser & {
    scripting?: { executeScript(options: { target: { tabId: number; allFrames?: boolean }; files: string[] }): Promise<unknown> };
  };
  if (extensionBrowser.scripting) await extensionBrowser.scripting.executeScript({ target: allFrames ? { tabId, allFrames } : { tabId }, files: [file] });
  else await browser.tabs.executeScript(tabId, allFrames ? { file, allFrames } : { file });
}

function assertLaunchTime(deadline?: number): void {
  if (deadline !== undefined && Date.now() >= deadline) throw new Error('Provider setup kept the front tab for too long.');
}

async function contentAnswers(tabId: number, provider: ProviderId): Promise<boolean> {
  return sendTabEvent(tabId, { type: 'content:ping', provider }).then(
    (response) => (response as { ok?: unknown } | undefined)?.ok === true,
    (error: unknown) => {
      // A rejected application request is not evidence that the receiver is missing.
      if (!/receiving end does not exist|could not establish connection|no receiver/i.test(String(error))) throw error;
      return false;
    },
  );
}

/** One slow resource can keep a usable page loading. Its script answers once the document is ready. */
async function isPageUsable(tab: Browser.tabs.Tab, tabId: number, provider: ProviderId): Promise<boolean> {
  return isProviderUrl(tab.url, provider) && (tab.status !== 'loading' || await contentAnswers(tabId, provider).catch(() => false));
}

async function ensureContentReceiver(tabId: number, provider: ProviderId, launchDeadline?: number): Promise<void> {
  assertLaunchTime(launchDeadline);
  if (await contentAnswers(tabId, provider)) return;
  assertLaunchTime(launchDeadline);
  await injectContentScript(tabId, 'providers');
  await new Promise((resolve) => setTimeout(resolve, 100));
}

/** A new tab can report that `about:blank` finished loading before it reaches the provider. */
async function waitForProviderPage(tabId: number, provider: ProviderId): Promise<Browser.tabs.Tab> {
  const deadline = Date.now() + PROVIDER_PAGE_TIMEOUT_MS;
  for (;;) {
    const tab = await browser.tabs.get(tabId);
    const arrived = isProviderUrl(tab.url, provider) || isProviderAuthenticationUrl(tab.url, provider);
    if ((arrived && tab.status !== 'loading') || Date.now() >= deadline) return tab;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Returns whether the provider page accepted the start. */
async function startContent(run: Run, provider: ProviderId, resumeOnly = false, launchDeadline?: number): Promise<boolean> {
  const providerRun = run.providerRuns[provider];
  if (!providerRun || isTerminalProviderStatus(providerRun.status)
    || providerRun.submission === 'fresh_run_required'
    || providerRun.captureReviewPending || providerRun.captureRecoveryInProgress) return false;
  const id = captureId(run.id, provider);
  if (launchDeadline === undefined && foregroundLaunches.has(id)) return false;
  try {
    const settings = await loadSettings();
    const captureAccepted = Boolean(await getJob(id) || await getCapture(id));
    const event = {
      type: 'content:start',
      runId: run.id,
      provider,
      query: run.query,
      appendString: providerRun.appendString,
      submittedQuery: providerRun.submittedQuery,
      geminiAutoApprove: settings.geminiAutoApprove,
      completionDebounceMs: settings.providers[provider].completionDebounceMs,
      resumeOnly,
      ...(launchDeadline !== undefined ? { awaitLaunch: true, launchDeadline } : {}),
      status: providerRun.status,
      submittedAt: providerRun.submittedAt,
      submission: providerRun.submission,
      researchTimedOutAt: providerRun.researchTimedOutAt,
      conversationKey: normalizeConversationKey(providerRun.conversationKey, provider),
      geminiReportAwaiting: providerRun.geminiReportAwaiting,
      captureAccepted,
    } as const;
    await ensureContentReceiver(providerRun.tabId, provider, launchDeadline);
    assertLaunchTime(launchDeadline);
    return (await sendTabEvent(providerRun.tabId, event) as { ok?: unknown } | undefined)?.ok === true;
  } catch {
    // The alarm sweep retries both storage reads and content-script startup.
    if (!resumeOnly && isSetupProviderStatus(providerRun.status)) {
      await traceLaunch(run.id, provider, false, [{ stage: 'attachment', outcome: 'failed' }]);
    }
    return false;
  }
}

/**
 * Runs setup with the provider's tab in front, because a background editor can keep visible text while its
 * Send control is suspended. A provider waits in line only once, and a failed start can be requested again.
 */
async function launchInForeground(run: Run, provider: ProviderId): Promise<void> {
  const id = captureId(run.id, provider);
  if (foregroundLaunches.has(id)) return;
  foregroundLaunches.add(id);
  try {
    await withForegroundTurn(run.windowId, async () => {
      const current = await getRun(run.id);
      const pending = current?.providerRuns[provider];
      if (!current || !pending || !isSetupProviderStatus(pending.status)) return;
      await withTabInFront(pending.tabId, run.windowId, () => {
        const deadline = Date.now() + FOREGROUND_LAUNCH_TIMEOUT_MS;
        const setup = async () => {
          const tab = await waitForProviderPage(pending.tabId, provider);
          assertLaunchTime(deadline);
          if (await isPageUsable(tab, pending.tabId, provider)) {
            const latest = await getRun(run.id);
            const providerRun = latest?.providerRuns[provider];
            if (latest && providerRun && isSetupProviderStatus(providerRun.status)) await startContent(latest, provider, false, deadline);
            return;
          }
          await traceLaunch(run.id, provider, false, [{ stage: 'attachment',
            outcome: isProviderAuthenticationUrl(tab.url, provider) ? 'login_required' : 'unavailable' }]);
        };
        // After setup stops at the deadline, ChatGPT may still need to put its model back.
        const holdMs = FOREGROUND_LAUNCH_TIMEOUT_MS + (provider === 'chatgpt' ? MODEL_RESTORE_TIMEOUT_MS + 2_000 : 0);
        return withTimeout(setup(), holdMs, 'Provider setup kept the front tab for too long.');
      });
    });
  } catch (error) {
    trace('request.failure', { runId: run.id, provider }, error);
  } finally {
    foregroundLaunches.delete(id);
  }
}

/** Setup needs the front tab. Monitoring does not. */
async function attachProvider(run: Run, provider: ProviderId): Promise<void> {
  if (isSetupProviderStatus(run.providerRuns[provider]!.status)) void launchInForeground(run, provider);
  else await startContent(run, provider, true);
}

async function runLaunchCheck(provider: ProviderId, useExistingDraft: boolean): Promise<LaunchCheckResult & { checkId: string; tabId?: number }> {
  if (!PROVIDERS.includes(provider)) throw new Error('Choose a supported provider.');
  const checkId = crypto.randomUUID();
  let tabId: number | undefined;
  const steps: LaunchStep[] = [];
  let result: LaunchCheckResult;
  try {
    const { id: testTabId, windowId } = await browser.tabs.create({ url: ADAPTERS[provider].entryUrl, active: false });
    if (testTabId === undefined || windowId === undefined) throw new Error('Provider tab could not be opened.');
    tabId = testTabId;
    const current = await waitForProviderPage(tabId, provider);
    if (isProviderAuthenticationUrl(current.url, provider)) {
      steps.push({ stage: 'attachment', outcome: 'login_required' });
      result = { ready: false, detail: `Sign in to ${ADAPTERS[provider].label} and run a new check.` };
    } else if (classifyProviderPage(current.url ?? '', provider).kind !== 'entry' || !await isPageUsable(current, tabId, provider)) {
      steps.push({ stage: 'attachment', outcome: 'unavailable' });
      result = { ready: false, detail: 'The test tab did not reach a new provider chat.' };
    } else {
      await ensureContentReceiver(tabId, provider);
      steps.push({ stage: 'attachment', outcome: 'found' });
      const response = await withForegroundTurn(windowId, () => withTabInFront(testTabId, windowId, () => withTimeout(
        sendTabEvent(testTabId, { type: 'content:check-launch', provider, useExistingDraft }),
        LAUNCH_CHECK_TIMEOUT_MS + MODEL_RESTORE_TIMEOUT_MS + 2_000,
        'The provider test tab did not finish setup.',
      ))) as (LaunchCheckResult & { steps: unknown }) | undefined;
      if (!response || typeof response.ready !== 'boolean' || typeof response.detail !== 'string' || !Array.isArray(response.steps)) {
        throw new Error('The provider did not return a launch result.');
      }
      steps.push(...response.steps.slice(-(MAX_LAUNCH_STEPS - 1)));
      result = { ready: response.ready, detail: response.detail };
    }
  } catch {
    steps.push({ stage: steps.length ? 'result' : 'attachment', outcome: 'failed' });
    result = { ready: false, detail: 'The extension could not complete the check in the test tab.' };
  }
  await traceLaunch(checkId, provider, true, steps);
  return { ...result, checkId: checkId.slice(0, 8), tabId };
}

async function createRun(queryInput: string, requestedWindowId?: number): Promise<Run> {
  const query = queryInput.trim();
  if (!query) throw new Error('Enter a research query.');
  const settings = await loadSettings();
  const browserSessionId = await getBrowserSessionId();
  const enabled = PROVIDERS.filter((provider) => settings.providers[provider].enabled);
  if (!enabled.length) throw new Error('Enable at least one provider in Options.');
  const currentWindow = requestedWindowId
    ? await browser.windows.get(requestedWindowId).catch(() => browser.windows.getCurrent())
    : await browser.windows.getCurrent();
  if (currentWindow.id === undefined) throw new Error('No browser window is available.');
  const now = Date.now();
  const id = crypto.randomUUID();
  const slug = slugify(query);
  const reportFolder = createReportFolder(slug, id);
  const tabs = await Promise.all(enabled.map((provider) => browser.tabs.create({ windowId: currentWindow.id, url: ADAPTERS[provider].entryUrl, active: false })));
  const providerRuns: Run['providerRuns'] = {};
  enabled.forEach((provider, index) => {
    const tabId = tabs[index]!.id;
    if (tabId === undefined) throw new Error(`Could not create the ${provider} tab.`);
    const appendString = settings.providers[provider].appendString;
    providerRuns[provider] = {
      provider,
      tabId,
      status: 'opening',
      submission: 'pending',
      submittedQuery: composeQuery(query, appendString),
      appendString,
      startedAt: now,
      attempts: 0,
      degraded: false,
      adapterVersion: ADAPTERS[provider].version,
    };
  });
  const run: Run = {
    recordVersion: 2,
    id,
    browserSessionId,
    query,
    createdAt: now,
    windowId: currentWindow.id,
    providerRuns,
    status: 'active',
    slug,
    reportFolder,
    downloadFolder: createDownloadFolder(settings.downloadRoot, slug, id),
  };
  const tabIds = tabs.flatMap((tab) => tab.id === undefined ? [] : [tab.id]);
  const updateTab = browser.tabs.update as unknown as (tabId: number, properties: Record<string, unknown>) => Promise<unknown>;
  await Promise.all(tabIds.map((tabId) => updateTab(tabId, { autoDiscardable: false }).catch(() => undefined)));
  try {
    const groupId = await (browser.tabs as typeof browser.tabs & { group(options: { tabIds: number[] }): Promise<number> }).group({ tabIds });
    run.tabGroupId = groupId;
    const date = new Date(now);
    await browser.tabGroups.update(groupId, { title: `${query.slice(0, 32)} · ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` });
  } catch {
    for (const providerRun of Object.values(providerRuns)) providerRun.degraded = true;
  }
  await putRun(run);
  for (const provider of enabled) void launchInForeground(run, provider);
  await broadcastRuns();
  return run;
}

async function mutateProvider(
  runId: string,
  provider: ProviderId,
  status: ProviderRunStatus,
  detail?: string,
  submittedAt?: number,
  reason?: ContentStateReason,
  conversationKey?: string,
  sender?: Browser.runtime.MessageSender,
  grokExpert?: boolean,
  geminiReportAwaiting?: string,
): Promise<Run> {
  const { run, value: changed } = await mutateStoredRun(runId, (storedRun) => {
    const providerRun = storedRun.providerRuns[provider];
    if (!providerRun) throw new CoordinatorRequestError('Provider run not found.', 'run_not_found');
    const navigationMode = status === 'interrupted'
      ? 'interrupted'
      : reason === 'provider_navigation' && status === 'manual_required'
        ? 'detached'
        : 'normal';
    const verifiedPage = verifyContentPage(providerRun, sender ?? {}, conversationKey, navigationMode);
    const previousSubmission = submissionState(providerRun);
    providerRun.submission ??= previousSubmission;
    if (reason === 'fresh_run_required' && status === 'manual_required' && verifiedPage.kind === 'conversation') {
      if (previousSubmission === 'fresh_run_required') return false;
      if (previousSubmission !== 'pending') {
        throw new CoordinatorRequestError('The provider already recorded a Send.', 'invalid_transition', providerSnapshot(providerRun));
      }
      providerRun.submission = 'fresh_run_required';
      providerRun.conversationKey = undefined;
    } else if (previousSubmission === 'fresh_run_required' && status !== 'interrupted') {
      throw new CoordinatorRequestError('Start a fresh run to submit this query.', 'invalid_transition', providerSnapshot(providerRun));
    } else if (reason === 'submission_attempted' && sender?.frameId === 0 && (status === 'submitting' || status === 'manual_required')
      && previousSubmission === 'pending') {
      providerRun.submission = 'attempted';
      // Resuming setup after this could send the query twice.
      providerRun.detachedSetupStatus = undefined;
    } else if (reason === 'submission_confirmed' && sender?.frameId === 0 && status === 'researching' && previousSubmission === 'attempted') {
      providerRun.submission = 'confirmed';
    }
    if (submissionIsUnverified(providerRun) && (status === 'researching' || status === 'awaiting_user')) {
      throw new CoordinatorRequestError('Provider submission has not been verified.', 'invalid_transition', providerSnapshot(providerRun));
    }
    if (providerRun.geminiReportAwaiting && (status === 'researching' || status === 'awaiting_user')) {
      throw new CoordinatorRequestError(GEMINI_REPORT_ATTENTION, 'invalid_transition', providerSnapshot(providerRun));
    }
    if (reason === 'gemini_report_ambiguous' && (provider !== 'gemini' || sender?.frameId !== 0
      || status !== 'manual_required' || submissionIsUnverified(providerRun)
      || typeof geminiReportAwaiting !== 'string' || !geminiReportAwaiting)) {
      throw new CoordinatorRequestError('The Gemini report could not be associated with this run.', 'invalid_transition', providerSnapshot(providerRun));
    }
    if ((status === 'opening' || status === 'awaiting_ready' || status === 'setting_mode') && providerRun.status === 'manual_required'
      && (providerRun.detachedSetupStatus === undefined || providerRun.submittedAt !== undefined)) {
      throw new CoordinatorRequestError('Setup can resume only after a recorded pre-submission redirect.', 'invalid_transition', providerSnapshot(providerRun));
    }
    validateProviderTransition(providerRun, status);
    const previousConversationKey = normalizeConversationKey(providerRun.conversationKey, provider);
    const previouslyDetached = providerRun.detachedAt !== undefined;
    const mayBind = !submissionIsUnverified(providerRun) && verifiedPage.kind === 'conversation';
    const conversationBound = mayBind && providerRun.conversationKey === undefined;
    if (mayBind) {
      providerRun.conversationKey = verifiedPage.conversationKey ?? previousConversationKey;
    }
    const timeout = reason === 'research_timeout' && status === 'manual_required';
    let submittedQuery = providerRun.submittedQuery;
    if (provider === 'grok' && status === 'submitting' && reason !== 'submission_attempted') {
      const query = composeQuery(storedRun.query, providerRun.appendString);
      submittedQuery = grokExpert === true ? grokExpertQuery(query) : query;
    }
    // Recording a Send says nothing new about what the user should do.
    const statusDetail = reason === 'submission_attempted' ? providerRun.statusDetail : detail;
    const awaitingReport = isTerminalProviderStatus(status) ? undefined
      : providerRun.geminiReportAwaiting ?? (reason === 'gemini_report_ambiguous' ? geminiReportAwaiting : undefined);
    const changed = providerRun.status !== status || providerRun.statusDetail !== statusDetail
      || providerRun.submittedQuery !== submittedQuery || providerRun.geminiReportAwaiting !== awaitingReport;
    providerRun.submittedQuery = submittedQuery;
    providerRun.geminiReportAwaiting = awaitingReport;
    const firstTimeout = timeout && providerRun.researchTimedOutAt === undefined;
    const enteredResearch = status === 'researching' && providerRun.status !== 'researching';
    const refreshedResearchInterval = status === 'researching' && submittedAt !== undefined
      && (providerRun.submittedAt === undefined || submittedAt > providerRun.submittedAt);
    if (verifiedPage.kind === 'detached') rememberDetachedSetupPhase(providerRun);
    providerRun.status = status;
    providerRun.statusDetail = statusDetail;
    if (verifiedPage.kind === 'detached') providerRun.detachedAt ??= Date.now();
    else if (verifiedPage.kind !== 'interrupted') providerRun.detachedAt = undefined;
    if (status === 'opening' || status === 'awaiting_ready' || status === 'setting_mode' || status === 'submitting'
      || status === 'researching' || isTerminalProviderStatus(status)) providerRun.detachedSetupStatus = undefined;
    if (enteredResearch || refreshedResearchInterval) {
      providerRun.submittedAt = submittedAt ?? Date.now();
      providerRun.researchTimedOutAt = undefined;
    } else {
      providerRun.submittedAt ??= submittedAt ?? (status === 'researching' ? Date.now() : undefined);
    }
    if (firstTimeout) providerRun.researchTimedOutAt = Date.now();
    if (isTerminalProviderStatus(status)) providerRun.completedAt ??= Date.now();
    storedRun.status = deriveRunStatus(storedRun);
    return timeout ? firstTimeout : changed || refreshedResearchInterval || conversationBound || previousSubmission !== providerRun.submission
      || previouslyDetached !== (providerRun.detachedAt !== undefined);
  });
  // The state is durable. UI side effects must not invalidate its acknowledgement.
  try {
    if (changed && isTerminalProviderStatus(status)) {
      await settleProvider(runId, provider, status === 'complete');
      return run;
    }
    if (changed && reason !== 'submission_attempted' && (status === 'awaiting_user' || status === 'manual_required')) {
      void createPlatform().notify(`attention:${runId}:${provider}`, `${ADAPTERS[provider].label} needs your input`, detail || 'Open the provider tab to continue.')
        .catch((error) => trace('notification.failure', { runId, provider }, error));
    }
    if (changed) await broadcastRuns();
  } catch (error) { trace('run.settlement_failed', { runId, provider }, error); }
  return run;
}

async function resolveCitationUrls(provider: ProviderId, citations: DomCitation[], signal?: AbortSignal): Promise<{ citations: DomCitation[]; resolved: number; unresolved: number }> {
  if (ADAPTERS[provider].urlResolution !== 'follow_redirect') return { citations, resolved: 0, unresolved: 0 };
  let resolved = 0;
  let unresolved = 0;
  const output: DomCitation[] = [];
  for (let index = 0; index < citations.length; index += 6) {
    throwIfCaptureTaskCancelled(signal);
    const batch = citations.slice(index, index + 6);
    output.push(...await Promise.all(batch.map(async (citation) => {
      let parsed: URL;
      try { parsed = new URL(citation.url); } catch { return citation; }
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'vertexaisearch.cloud.google.com') return citation;
      const cached = await getRedirect(citation.url).catch(() => undefined);
      throwIfCaptureTaskCancelled(signal);
      if (cached) { resolved += 1; return { ...citation, url: cached }; }
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, 5000);
      try {
        const response = await fetch(citation.url, { redirect: 'follow', signal: controller.signal });
        throwIfCaptureTaskCancelled(signal);
        if (!response.url || response.url === citation.url) throw new Error('Redirect did not resolve');
        await putRedirect(citation.url, response.url).catch(() => undefined);
        resolved += 1;
        return { ...citation, originalUrl: citation.url, url: response.url };
      } catch {
        throwIfCaptureTaskCancelled(signal);
        unresolved += 1;
        return citation;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    })));
  }
  return { citations: output, resolved, unresolved };
}

function validateCurrentResponseSnapshot(value: unknown): CurrentResponseSnapshot {
  if (!value || typeof value !== 'object') throw new Error('Provider did not return a response snapshot.');
  const candidate = value as Partial<CurrentResponseSnapshot>;
  if (!candidate.provider || !PROVIDERS.includes(candidate.provider)
    || typeof candidate.pageUrl !== 'string'
    || (candidate.activeRunId !== undefined && typeof candidate.activeRunId !== 'string')
    || (candidate.conversationKey !== undefined && typeof candidate.conversationKey !== 'string')
    || typeof candidate.domMarkdown !== 'string' || (!candidate.domMarkdown.trim()
      && !(candidate.provider === 'chatgpt' && candidate.reportFrame))
    || !Array.isArray(candidate.domCitations)
    || (candidate.sourceWarnings !== undefined && (!Array.isArray(candidate.sourceWarnings)
      || !candidate.sourceWarnings.every((warning) => typeof warning === 'string')))) {
    throw new Error('Provider returned an invalid response snapshot.');
  }
  const optionalString = (value: unknown) => value === undefined || typeof value === 'string';
  const validCitations = candidate.domCitations.every((citation) => {
    if (!citation || typeof citation !== 'object'
      || typeof citation.url !== 'string'
      || !Number.isSafeInteger(citation.domOrder) || citation.domOrder < 0
      || typeof citation.contextBefore !== 'string'
      || typeof citation.contextAfter !== 'string'
      || !optionalString(citation.originalUrl)
      || !optionalString(citation.title)
      || !optionalString(citation.markerText)) return false;
    try { return ['http:', 'https:'].includes(new URL(citation.url).protocol); }
    catch { return false; }
  });
  if (!validCitations) throw new Error('Provider returned invalid citation data.');
  return {
    provider: candidate.provider,
    pageUrl: candidate.pageUrl,
    activeRunId: candidate.activeRunId,
    conversationKey: candidate.conversationKey,
    domMarkdown: candidate.domMarkdown,
    domCitations: candidate.domCitations,
    sourceWarnings: candidate.sourceWarnings,
    reportFrame: candidate.provider === 'chatgpt' && candidate.reportFrame
      ? { token: typeof candidate.reportFrame.token === 'string' ? candidate.reportFrame.token : undefined } : undefined,
  };
}

interface ExpectedCurrentResponse {
  runId: string;
  conversationKey?: string;
}

type SupportedProviderPage = Exclude<ProviderPageIdentity, { kind: 'unsupported' }>;

function requireSupportedProviderPage(value: string | undefined, provider: ProviderId): SupportedProviderPage {
  const page = value ? classifyProviderPage(value, provider) : { kind: 'unsupported' } as const;
  if (page.kind === 'unsupported') {
    throw new CoordinatorRequestError(
      'Provider tab is not showing a supported conversation or entry page.',
      'conversation_mismatch',
    );
  }
  return page;
}

function providerPagesMatch(left: SupportedProviderPage, right: SupportedProviderPage, provider: ProviderId): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === 'entry'
    || (right.kind === 'conversation' && conversationKeysMatch(left.key, right.key, provider));
}

function assertCurrentResponseIdentity(
  snapshot: CurrentResponseSnapshot,
  provider: ProviderId,
  operationPage: SupportedProviderPage,
  expected?: ExpectedCurrentResponse,
): void {
  if (snapshot.provider !== provider || !isProviderUrl(snapshot.pageUrl, provider)) {
    throw new CoordinatorRequestError('Provider response identity did not match the requested provider.', 'conversation_mismatch');
  }
  const snapshotPage = requireSupportedProviderPage(snapshot.pageUrl, provider);
  const snapshotConversationKey = normalizeConversationKey(snapshot.conversationKey, provider);
  const conflictingRun = expected && snapshot.activeRunId !== undefined && snapshot.activeRunId !== expected.runId;
  const pageMismatch = !providerPagesMatch(snapshotPage, operationPage, provider);
  const conversationMismatch = operationPage.kind === 'conversation'
    ? !conversationKeysMatch(snapshotConversationKey, operationPage.key, provider)
    : snapshotConversationKey !== undefined;
  if (conflictingRun || pageMismatch || conversationMismatch) {
    throw new CoordinatorRequestError('Provider tab is showing a different or unverified conversation.', 'conversation_mismatch');
  }
}

async function readCurrentResponse(tabId: number, provider: ProviderId, expected?: ExpectedCurrentResponse) {
  const tab = await browser.tabs.get(tabId);
  const operationPage = requireSupportedProviderPage(tab.url, provider);
  const expectedConversationKey = normalizeConversationKey(expected?.conversationKey, provider);
  if (expectedConversationKey) {
    if (operationPage.kind !== 'conversation'
      || !conversationKeysMatch(expectedConversationKey, operationPage.key, provider)) {
      throw new CoordinatorRequestError('Provider tab is no longer on the expected conversation.', 'conversation_mismatch');
    }
  } else if (expected && operationPage.kind !== 'entry') {
    throw new CoordinatorRequestError('Provider tab is showing an unverified conversation.', 'conversation_mismatch');
  }
  await ensureContentReceiver(tabId, provider);
  const operationConversationKey = operationPage.kind === 'conversation' ? operationPage.key : undefined;
  const readSnapshot = async () => {
    const response = validateCurrentResponseSnapshot(await sendTabEvent(tabId, {
      type: 'capture:dom-current', provider, runId: expected?.runId, conversationKey: operationConversationKey,
    }));
    assertCurrentResponseIdentity(response, provider, operationPage, expected);
    return response;
  };
  let snapshot = await readSnapshot();
  let title = tab.title;
  if (snapshot.reportFrame && !snapshot.reportFrame.token) {
    // A card that loaded before the extension did has no script to answer for it.
    await injectContentScript(tabId, 'chatgpt-plan', true).catch(() => undefined);
    snapshot = await readSnapshot();
  }
  if (snapshot.reportFrame) {
    const { token } = snapshot.reportFrame;
    const report = token ? await sendTabEvent(tabId, { type: 'chatgpt:read-plan-report', token }, true).catch(() => undefined) : undefined;
    if (report === undefined) throw new Error('The ChatGPT research card did not respond. Reload its tab and export again.');
    if (!report || typeof report !== 'object') {
      throw new Error('ChatGPT has not finished this research report. Export it when the report is complete.');
    }
    const payload = report as { title?: unknown; domMarkdown?: unknown; domCitations?: unknown; sourceWarnings?: unknown };
    snapshot = validateCurrentResponseSnapshot({ ...snapshot, reportFrame: undefined, domMarkdown: payload.domMarkdown,
      domCitations: payload.domCitations, sourceWarnings: payload.sourceWarnings });
    if (typeof payload.title === 'string' && payload.title.trim()) title = payload.title;
  }
  const resolved = await resolveCitationUrls(provider, snapshot.domCitations);
  const reconciled = reconcileCitations(snapshot.domMarkdown, resolved.citations, ADAPTERS[provider].citationMarkerStyle);
  const confirmPage = async () => {
    const currentTab = await browser.tabs.get(tabId);
    const currentPage = requireSupportedProviderPage(currentTab.url, provider);
    if (!providerPagesMatch(currentPage, operationPage, provider)) {
      throw new CoordinatorRequestError('Provider tab changed before the response could be exported.', 'conversation_mismatch');
    }
  };
  return { title, markdown: buildCurrentResponseCopy(reconciled.markdown, reconciled.citations, snapshot.sourceWarnings), confirmPage };
}

async function copyCurrentResponse(tabId: number, provider: ProviderId, expected?: ExpectedCurrentResponse): Promise<void> {
  const report = await readCurrentResponse(tabId, provider, expected);
  await withClipboardLock(async () => {
    await report.confirmPage();
    await createPlatform().writeClipboard(report.markdown);
  });
}

async function downloadCurrentResponse(tabId: number, provider: ProviderId, expected?: ExpectedCurrentResponse): Promise<void> {
  const report = await readCurrentResponse(tabId, provider, expected);
  const filename = `${provider}-${slugify(report.title ?? 'research-report')}.md`;
  const result = await createPlatform().downloadText(filename, report.markdown, report.confirmPage);
  if ('error' in result) throw result.error;
}

async function registerCopyCurrentContextMenu(): Promise<void> {
  const registration = contextMenuRegistrationTail.catch(() => undefined).then(async () => {
    // ChatGPT shows its report in a frame on another origin.
    const documentUrlPatterns = [...Object.values(ADAPTERS).map((adapter) => `${adapter.origin}/*`), CHATGPT_PLAN_MATCH];
    for (const [id, title] of [[COPY_CURRENT_MENU_ID, 'Copy current response'], [DOWNLOAD_CURRENT_MENU_ID, 'Download current Markdown']] as const) {
      await browser.contextMenus.remove(id).catch(() => undefined);
      browser.contextMenus.create({ id, title, contexts: ['page', 'frame'], documentUrlPatterns });
    }
  });
  contextMenuRegistrationTail = registration;
  await registration;
}

async function handleCopyCurrentContextMenu(info: Browser.contextMenus.OnClickData, tab?: Browser.tabs.Tab): Promise<void> {
  const download = info.menuItemId === DOWNLOAD_CURRENT_MENU_ID;
  if (!download && info.menuItemId !== COPY_CURRENT_MENU_ID) return;
  const action = download ? 'download' : 'copy';
  const provider = tab?.url ? providerFromUrl(tab.url) : undefined;
  try {
    if (tab?.id === undefined || !provider) throw new Error('Open a supported provider response before exporting.');
    await (download ? downloadCurrentResponse : copyCurrentResponse)(tab.id, provider);
  } catch (error) {
    await createPlatform().notify(
      `${action}-current:${tab?.id ?? 'unavailable'}`,
      `Could not ${action} current response`,
      error instanceof Error ? error.message : String(error),
    ).catch(() => undefined);
    return;
  }
  await createPlatform().notify(
    `${action}-current:${tab!.id}`, `${ADAPTERS[provider!].label} ${download ? 'Markdown download started' : 'response copied'}`,
    download ? 'The Markdown file includes the report and its available sources.' : 'The current normalized response is on your clipboard.',
  ).catch((error) => console.error('Could not show the Copy current success notification.', errorKind(error)));
}

class CaptureTaskCancelledError extends Error {
  constructor() {
    super('Capture task was superseded.');
    this.name = 'CaptureTaskCancelledError';
  }
}

function throwIfCaptureTaskCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CaptureTaskCancelledError();
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface CaptureLeaseGuard {
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
}

async function clipboardCapture(
  platform: BrowserPlatform,
  job: CaptureJob,
  guard?: CaptureLeaseGuard,
): Promise<{ text: string; restored: boolean } | undefined> {
  const domMarkdown = job.domMarkdown.trim();
  const hasVerifiableDom = domMarkdown.length >= 20;
  const settings = await loadSettings();
  const attemptCapture = async (allowCopyOnly = false): Promise<{ text: string; restored: boolean }> => {
    if (guard) await guard.assertCurrent();
    const original = await platform.readClipboard();
    const sentinel = `__DRFO_COPY_${crypto.randomUUID()}__`;
    let primed = false;
    let observed: string | undefined;
    let copyConfirmed = false;
    let providerCopyObserved = false;
    try {
      if (guard) await guard.assertCurrent();
      await platform.writeClipboard(sentinel);
      primed = true;
      if (await platform.readClipboard() !== sentinel) throw new Error('Could not verify the clipboard capture sentinel.');
      if (guard) await guard.assertCurrent();
      const expiresAt = Date.now() + COPY_REQUEST_VALID_MS;
      const clickResult = await withTimeout(sendTabEvent(job.tabId, {
        type: 'capture:copy-now', jobId: job.id, conversationKey: job.conversationKey, expiresAt,
      }), COPY_REQUEST_TIMEOUT_MS, 'Provider copy request timed out.');
      copyConfirmed = Boolean(clickResult && typeof clickResult === 'object'
        && 'copyConfirmed' in clickResult && clickResult.copyConfirmed === true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      observed = await platform.readClipboard();
      const resemblesDomReport = hasVerifiableDom
        && (tokenSimilarity(observed, domMarkdown) >= 0.45 || tokenContainment(observed, domMarkdown) >= 0.8);
      providerCopyObserved = copyConfirmed || resemblesDomReport;
      if (guard) await guard.assertCurrent();
      const confirmedShortCopy = copyConfirmed && (resemblesDomReport || (allowCopyOnly && !hasVerifiableDom));
      if (observed === sentinel
        || !observed.trim()
        || (observed.trim().length < 40 && !confirmedShortCopy)
        || (!resemblesDomReport && !(allowCopyOnly && !hasVerifiableDom && copyConfirmed))) {
        throw new Error('Provider copy did not produce a new report.');
      }
      let restored = false;
      if (settings.restoreClipboard) {
        const current = await platform.readClipboard();
        if (current === observed) {
          await platform.writeClipboard(original);
          restored = true;
        }
      }
      return { text: observed, restored };
    } catch (error) {
      if (primed) {
        const current = await platform.readClipboard().catch(() => undefined);
        if (current === sentinel
          || (settings.restoreClipboard && providerCopyObserved && observed !== undefined && current === observed)) {
          await platform.writeClipboard(original).catch(() => undefined);
        }
      }
      if (error instanceof CaptureTaskCancelledError) throw error;
      throw error;
    }
  };
  const copied = await withClipboardLock(async () => {
    if (guard) await guard.assertCurrent();
    for (let attempt = 0; hasVerifiableDom && attempt < 2; attempt += 1) {
      try { return await attemptCapture(); }
      catch (error) {
        if (error instanceof CaptureTaskCancelledError) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    if (guard) await guard.assertCurrent();
    return undefined;
  });
  const userIsActive = () => Date.now() - lastNonRunInteractionAt < 5000;
  if (copied || job.tabUnavailable || userIsActive()) return copied;
  try {
    const { windowId } = await browser.tabs.get(job.tabId);
    // Wait for the front tab first. Holding the clipboard meanwhile would block Copy during a launch.
    return await withForegroundTurn(windowId, () => withClipboardLock(async () => {
      if (guard) await guard.assertCurrent();
      if (userIsActive()) return undefined;
      return withTabInFront(job.tabId, windowId, async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return attemptCapture(!hasVerifiableDom);
      });
    }));
  } catch (error) {
    if (error instanceof CaptureTaskCancelledError) throw error;
    return undefined;
  }
}

async function persistCaptureJob(
  job: CaptureJob,
  copied: { text: string; restored: boolean } | undefined,
  signal: AbortSignal,
): Promise<Capture> {
  const rawMarkdown = copied?.text || job.domMarkdown;
  if (!isUsableCaptureJobReport(job, rawMarkdown)) {
    throw new Error('Clipboard and DOM capture did not contain a usable report.');
  }
  let normalizedMarkdown = rawMarkdown;
  let citations: Capture['citations'] = [];
  let unplacedCitationCount = 0;
  let urlsResolved = 0;
  let urlsUnresolved = 0;
  let researchTrail: Capture['researchTrail'];
  let metadataDegraded = false;
  let captureMethod: Capture['captureMethod'] = copied ? (job.domCitations.length ? 'copy+dom' : 'copy_only') : 'dom_only';
  try {
    const resolved = await resolveCitationUrls(job.provider, job.domCitations, signal);
    throwIfCaptureTaskCancelled(signal);
    const reconciled = reconcileCitations(rawMarkdown, resolved.citations, ADAPTERS[job.provider].citationMarkerStyle);
    normalizedMarkdown = reconciled.markdown;
    citations = reconciled.citations;
    unplacedCitationCount = reconciled.unplacedCitationCount;
    urlsResolved = resolved.resolved;
    urlsUnresolved = resolved.unresolved;
  } catch (error) {
    throwIfCaptureTaskCancelled(signal);
    if (!isUsableCaptureJobReport(job)) throw error;
    trace('capture.degraded', job, error);
    // Malformed citation metadata must not destroy the already-verified
    // report. Keep its plain DOM text as a degraded, citation-free artifact.
    normalizedMarkdown = job.domMarkdown;
    captureMethod = 'dom_only';
    citations = [];
    unplacedCitationCount = 0;
    urlsResolved = 0;
    urlsUnresolved = 0;
    metadataDegraded = true;
  }
  if (job.researchTrail && !metadataDegraded) {
    try { researchTrail = normalizeResearchTrail(job.researchTrail, citations); }
    catch (error) { metadataDegraded = true; trace('capture.degraded', job, error); }
  }
  const capture: Capture = {
    rawMarkdown: captureMethod === 'dom_only' && copied ? job.domMarkdown : rawMarkdown,
    normalizedMarkdown,
    citations,
    captureMethod,
    unplacedCitationCount,
    capturedAt: Date.now(),
    urlsResolved,
    urlsUnresolved,
    metadataDegraded: metadataDegraded || undefined,
    verifiedDom: job.domOnly,
    sourceWarnings: job.sourceWarnings,
    title: job.title,
    researchTrail,
  };
  return capture;
}

async function completeProviderCapture(
  runId: string,
  provider: ProviderId,
  captureIdValue: string,
  interruptForNavigation = false,
): Promise<boolean> {
  const result = await withCaptureAndRunLock(runId, provider, () => commitCaptureJob({
    id: captureIdValue, runId, provider, interruptForNavigation,
  }));
  if (result.outcome === 'missing_owner') throw new Error(`Could not link ${provider} capture to its provider run.`);
  if (result.outcome !== 'committed') throw new Error('Captured report is unavailable.');
  startSettlement(runId, provider, result.completed);
  return result.completed;
}

async function retryPausedCapture(runId: string, provider: ProviderId): Promise<void> {
  const id = captureId(runId, provider);
  const result = await withCaptureAndRunLock(runId, provider, () => scheduleCaptureRecovery(id, runId, provider));
  if (result.outcome === 'missing_owner') {
    throw new CoordinatorRequestError('Run not found.', 'run_not_found');
  }
  if (result.outcome === 'review_required') {
    await broadcastRuns();
    throw new CoordinatorRequestError(
      'A retained report needs review before capture recovery can continue.',
      'capture_review_required',
      providerSnapshot(result.run.providerRuns[provider]!),
    );
  }
  if (result.outcome === 'unavailable') {
    if (result.resumeRecommended) await resumeProviderAfterRecoveryRemoval(result.run, provider, true);
    await broadcastRuns();
    throw new CoordinatorRequestError('No retained report is available for capture retry.', 'invalid_transition');
  }
  trace('capture.retry', { runId, provider });
  scheduleCaptureTask({ id, runId, provider }, true);
  await broadcastRuns();
}

type OwnedProviderTab = { kind: 'original'; atEntry: boolean }
  | { kind: 'recoverable' | 'different_conversation' | 'external' | 'unavailable' };

async function classifyOwnedProviderTab(providerRun: ProviderRun): Promise<OwnedProviderTab> {
  let url: string | undefined;
  try { url = (await browser.tabs.get(providerRun.tabId)).url; }
  catch { return { kind: 'unavailable' }; }
  if (!url) return { kind: 'unavailable' };
  if (isProviderAuthenticationUrl(url, providerRun.provider)) return { kind: 'recoverable' };
  if (!isProviderUrl(url, providerRun.provider)) return { kind: 'external' };
  const page = classifyProviderPage(url, providerRun.provider);
  const boundKey = normalizeConversationKey(providerRun.conversationKey, providerRun.provider);
  if (providerRun.conversationKey !== undefined && boundKey === undefined) return { kind: 'different_conversation' };
  if (page.kind === 'conversation') {
    return boundKey && !conversationKeysMatch(boundKey, page.key, providerRun.provider)
      ? { kind: 'different_conversation' } : { kind: 'original', atEntry: false };
  }
  return page.kind === 'entry' && boundKey === undefined
    ? { kind: 'original', atEntry: true } : { kind: 'recoverable' };
}

interface CaptureTaskTarget {
  id: string;
  runId: string;
  provider: ProviderId;
}

type CaptureTaskClaim =
  | { kind: 'none' }
  | { kind: 'link' }
  | { kind: 'work'; job: CaptureJob; providerRun: ProviderRun };

async function claimCaptureTask(
  target: CaptureTaskTarget,
  leaseToken: string,
  signal: AbortSignal,
  supersede: boolean,
): Promise<CaptureTaskClaim> {
  return withCaptureAndRunLock(target.runId, target.provider, async () => {
    const [capture, job, run] = await Promise.all([
      getCapture(target.id), getJob(target.id), getRun(target.runId),
    ]);
    // A task cancelled while it waited for the lock must not leave a lease behind.
    throwIfCaptureTaskCancelled(signal);
    const providerRun = run?.providerRuns[target.provider];
    if (capture && providerRun) return { kind: 'link' };
    if (!job) return { kind: 'none' };
    if (!run || !providerRun) {
      if (job.state === 'orphaned' && Date.now() - (job.orphanedAt ?? job.createdAt) >= ORPHAN_JOB_RETENTION_MS) {
        await deleteJob(job.id);
      } else {
        await putJob(orphanCaptureJob(job));
      }
      return { kind: 'none' };
    }
    let jobChanged = false;
    if (job.state === 'orphaned') {
      job.state = 'queued';
      job.orphanedAt = undefined;
      jobChanged = true;
    }
    // A superseding task replaces whichever generation holds the lease.
    const claimable = supersede && job.state === 'leased' ? { ...job, state: 'queued' as const } : job;
    if (!captureJobIsEligible(claimable, providerRun)) {
      if (jobChanged) await putJob(job);
      return { kind: 'none' };
    }
    job.state = 'leased';
    job.leasedAt = Date.now();
    job.leaseToken = leaseToken;
    await putJob(job);
    return { kind: 'work', job: structuredClone(job), providerRun: structuredClone(providerRun) };
  });
}

type PreparedCaptureAttempt =
  | { kind: 'stale' }
  | { kind: 'discarded' }
  | { kind: 'deferred'; run: Run; notify: boolean }
  | { kind: 'ready'; job: CaptureJob; navigatedAway: boolean; forceDomFallback: boolean; broadcast: boolean };

async function prepareCaptureAttempt(
  target: CaptureTaskTarget,
  leaseToken: string,
  page: Pick<OwnedProviderTab, 'kind'>,
): Promise<PreparedCaptureAttempt> {
  return withCaptureAndRunLock(target.runId, target.provider, async () => {
    const [job, run] = await Promise.all([getJob(target.id), getRun(target.runId)]);
    if (!job || job.state !== 'leased' || job.leaseToken !== leaseToken) return { kind: 'stale' };
    const providerRun = run?.providerRuns[target.provider];
    if (!run || !providerRun) {
      await putJob(orphanCaptureJob(job));
      return { kind: 'stale' };
    }
    const navigatedAway = page.kind === 'different_conversation' || page.kind === 'external';
    let broadcast = false;
    let forceDomFallback = Boolean(job.domOnly || job.tabUnavailable
      || isTerminalProviderStatus(providerRun.status)
      || job.attempts >= MAX_CAPTURE_ATTEMPTS
      || (job.deferredForNavigation && Date.now() - (job.deferredAt ?? job.createdAt) >= NAVIGATION_DEFERRAL_MS));
    if (page.kind === 'unavailable') {
      job.tabUnavailable = true;
      forceDomFallback = true;
    } else if (navigatedAway) {
      forceDomFallback = true;
    } else if (page.kind === 'recoverable' && !forceDomFallback) {
      job.deferredForNavigation = true;
      job.deferredAt ??= Date.now();
      job.state = 'queued';
      job.leasedAt = undefined;
      job.leaseToken = undefined;
      await putJob(job);
      let notify = false;
      if (!isTerminalProviderStatus(providerRun.status)) {
        notify = providerRun.detachedAt === undefined;
        assertTransition(providerRun.status, 'manual_required');
        rememberDetachedSetupPhase(providerRun);
        providerRun.status = 'manual_required';
        providerRun.statusDetail = `Return to the original ${ADAPTERS[target.provider].label} conversation to finish saving.`;
        providerRun.detachedAt ??= Date.now();
        run.status = deriveRunStatus(run);
        await putRun(run);
      }
      return { kind: 'deferred', run, notify };
    } else if (page.kind === 'original' && job.deferredForNavigation) {
      job.deferredForNavigation = undefined;
      job.deferredAt = undefined;
    }
    if (!isTerminalProviderStatus(providerRun.status) && providerRun.status !== 'capturing') {
      if (!canTransition(providerRun.status, 'capturing')) {
        await deleteJob(job.id);
        return { kind: 'discarded' };
      }
      providerRun.status = 'capturing';
      providerRun.statusDetail = undefined;
      run.status = deriveRunStatus(run);
      await putRun(run);
      broadcast = true;
    }
    if (job.attempts < MAX_CAPTURE_ATTEMPTS) job.attempts += 1;
    await putJob(job);
    return { kind: 'ready', job: structuredClone(job), navigatedAway, forceDomFallback, broadcast };
  });
}

async function handleCaptureTaskFailure(
  target: CaptureTaskTarget,
  leaseToken: string,
  error: unknown,
  navigatedAway: boolean,
): Promise<void> {
  const outcome = await withCaptureAndRunLock(target.runId, target.provider, async () => {
    const [job, run] = await Promise.all([getJob(target.id), getRun(target.runId)]);
    if (!job || job.state !== 'leased' || job.leaseToken !== leaseToken) return { kind: 'stale' } as const;
    const providerRun = run?.providerRuns[target.provider];
    if (!run || !providerRun) {
      await putJob(orphanCaptureJob(job));
      return { kind: 'stale' } as const;
    }
    if (job.attempts < MAX_CAPTURE_ATTEMPTS) {
      job.state = 'leased';
      job.leasedAt = Date.now();
      job.leaseToken = undefined;
      await putJob(job);
      return { kind: 'retry_later' } as const;
    }
    if (isUsableCaptureJobReport(job)) {
      job.state = 'paused';
      job.failurePending = !isTerminalProviderStatus(providerRun.status);
      job.leasedAt = undefined;
      job.leaseToken = undefined;
      job.tabUnavailable = true;
      job.deferredForNavigation = undefined;
      job.deferredAt = undefined;
      try { await putJob(job); }
      catch (pauseError) {
        trace('capture.pause_failed', { ...target, attemptId: leaseToken }, pauseError);
      }
      providerRun.captureReviewPending = undefined;
      providerRun.captureRecoveryInProgress = undefined;
      providerRun.captureRecoveryPending = true;
      let terminalized = false;
      if (!isTerminalProviderStatus(providerRun.status)) {
        providerRun.status = 'failed';
        providerRun.statusDetail = CAPTURE_STORAGE_FAILURE_DETAIL;
        providerRun.captureRecoveryReason = 'storage_failure';
        providerRun.completedAt ??= Date.now();
        run.status = deriveRunStatus(run);
        terminalized = true;
      }
      let runPersisted = true;
      try { await putRun(run, terminalized ? [queueFailure(run, providerRun)] : []); }
      catch (stateError) {
        runPersisted = false;
        trace('capture.storage_failed', { ...target, attemptId: leaseToken }, stateError);
      }
      return { kind: 'paused', run, terminalized: terminalized && runPersisted } as const;
    }
    let terminalized = false;
    if (!isTerminalProviderStatus(providerRun.status)) {
      providerRun.status = navigatedAway ? 'interrupted' : 'failed';
      providerRun.statusDetail = navigatedAway
        ? 'Provider tab navigated away before clipboard capture completed.'
        : error instanceof Error ? error.message : String(error);
      providerRun.completedAt ??= Date.now();
      run.status = deriveRunStatus(run);
      await putRun(run, [queueFailure(run, providerRun)]);
      terminalized = true;
    }
    await deleteJob(job.id);
    return { kind: 'failed', terminalized } as const;
  });
  if (outcome.kind === 'retry_later') {
    trace('capture.retry', { ...target, attemptId: leaseToken }, error);
    return;
  }
  if (outcome.kind === 'paused') {
    trace('capture.pause', { ...target, attemptId: leaseToken }, error);
    if (outcome.terminalized) startSettlement(target.runId, target.provider);
    await broadcastRuns();
    void createPlatform().notify(
      `attention:${target.runId}:${target.provider}`,
      `${ADAPTERS[target.provider].label} report needs a retry`,
      'A verified report was retained, but capture storage failed. Retry the report from history.',
    ).catch((error) => trace('notification.failure', target, error));
  } else if (outcome.kind === 'failed' && outcome.terminalized) {
    trace('capture.failure', { ...target, attemptId: leaseToken }, error);
    startSettlement(target.runId, target.provider);
  }
}

async function runCaptureTask(
  target: CaptureTaskTarget,
  leaseToken: string,
  signal: AbortSignal,
  supersede: boolean,
): Promise<void> {
  const platform = createPlatform();
  throwIfCaptureTaskCancelled(signal);
  const claim = await claimCaptureTask(target, leaseToken, signal, supersede);
  throwIfCaptureTaskCancelled(signal);
  if (claim.kind === 'none') return;
  if (claim.kind === 'link') {
    await completeProviderCapture(target.runId, target.provider, target.id);
    return;
  }
  trace('capture.claim', { ...target, attemptId: leaseToken, attempt: claim.job.attempts + 1 });
  const page = claim.job.tabUnavailable
    ? { kind: 'unavailable' } as const
    : await classifyOwnedProviderTab(claim.providerRun);
  throwIfCaptureTaskCancelled(signal);
  const attempt = await prepareCaptureAttempt(target, leaseToken, page);
  throwIfCaptureTaskCancelled(signal);
  if (attempt.kind === 'stale' || attempt.kind === 'discarded') return;
  if (attempt.kind === 'deferred') {
    if (attempt.notify) void platform.notify(
      `attention:${target.runId}:${target.provider}`,
      `${ADAPTERS[target.provider].label} needs your input`,
      attempt.run.providerRuns[target.provider]!.statusDetail!,
    ).catch((error) => trace('notification.failure', target, error));
    await broadcastRuns();
    return;
  }
  if (attempt.broadcast) {
    await broadcastRuns();
  }
  const guard: CaptureLeaseGuard = {
    signal,
    assertCurrent: async () => {
      throwIfCaptureTaskCancelled(signal);
      const current = await getJob(target.id);
      throwIfCaptureTaskCancelled(signal);
      if (!current || current.state !== 'leased' || current.leaseToken !== leaseToken) {
        throw new CaptureTaskCancelledError();
      }
    },
  };
  try {
    await guard.assertCurrent();
    const copied = attempt.forceDomFallback ? undefined : await clipboardCapture(platform, attempt.job, guard);
    if (!copied && !attempt.forceDomFallback) trace('capture.clipboard_fallback', { ...target, attemptId: leaseToken });
    await guard.assertCurrent();
    const capture = await persistCaptureJob(attempt.job, copied, signal);
    throwIfCaptureTaskCancelled(signal);
    const committed = await withCaptureAndRunLock(target.runId, target.provider, () => commitCaptureJob({
      id: target.id,
      runId: target.runId,
      provider: target.provider,
      capture,
      expectedLeaseToken: leaseToken,
      interruptForNavigation: attempt.navigatedAway,
    }));
    if (committed.outcome === 'committed') {
      trace('capture.commit', {
        ...target, attemptId: leaseToken, elapsedMs: Date.now() - claim.job.createdAt, method: capture.captureMethod,
      });
      startSettlement(target.runId, target.provider, committed.completed || Boolean(claim.providerRun.captureRecoveryInProgress));
    } else {
      trace('capture.stale', { ...target, attemptId: leaseToken });
    }
  } catch (error) {
    if (error instanceof CaptureTaskCancelledError) return;
    await handleCaptureTaskFailure(target, leaseToken, error, attempt.navigatedAway);
  }
}

function abortActiveCaptureTask(id: string): void {
  const generation = activeCaptureTaskGenerations.get(id);
  if (generation) activeCaptureTaskControllers.get(`${id}\u0000${generation}`)?.abort();
}

/**
 * Cancelled tasks give up their slot at once but still wind down: the clipboard
 * lock must outlive the provider's copy so the user's clipboard can be restored.
 */
function occupiedCaptureSlots(): number {
  return [...activeCaptureTaskControllers.values()].filter(({ signal }) => !signal.aborted).length;
}

function startPendingCaptureTasks(): void {
  while (occupiedCaptureSlots() < MAX_CONCURRENT_CAPTURE_TASKS) {
    const next = [...pendingCaptureTasks].find(([id, pending]) => (
      pending.supersede || !activeCaptureTaskGenerations.has(id)
    ));
    if (!next) return;
    const [id, pending] = next;
    const { target } = pending;
    pendingCaptureTasks.delete(id);
    const generation = crypto.randomUUID();
    const taskKey = `${target.id}\u0000${generation}`;
    const controller = new AbortController();
    const schedulerEpoch = captureSchedulerEpoch;
    activeCaptureTaskGenerations.set(target.id, generation);
    activeCaptureTaskControllers.set(taskKey, controller);
    const promise = runCaptureTask(target, generation, controller.signal, pending.supersede)
      .catch((error) => {
        if (!controller.signal.aborted && !(error instanceof CaptureTaskCancelledError)) {
          failedCaptureTaskIds.add(target.id);
          trace('capture.failure', { ...target, attemptId: generation }, error);
        }
      })
      .finally(() => {
        activeCaptureTasks.delete(taskKey);
        activeCaptureTaskControllers.delete(taskKey);
        if (activeCaptureTaskGenerations.get(target.id) === generation) {
          activeCaptureTaskGenerations.delete(target.id);
        }
        if (schedulerEpoch === captureSchedulerEpoch) {
          startPendingCaptureTasks();
          requestCaptureQueueScan();
        }
      });
    activeCaptureTasks.set(taskKey, promise);
  }
}

function scheduleCaptureTask(target: CaptureTaskTarget, supersede = false): void {
  if (supersede) {
    const previous = activeCaptureTaskGenerations.get(target.id);
    if (previous) trace('capture.cancel', { ...target, attemptId: previous });
    abortActiveCaptureTask(target.id);
    failedCaptureTaskIds.delete(target.id);
  } else if (activeCaptureTaskGenerations.has(target.id) || pendingCaptureTasks.has(target.id)) return;
  pendingCaptureTasks.set(target.id, { target, supersede });
  startPendingCaptureTasks();
}

async function processCaptureQueuePass(schedulerEpoch = captureSchedulerEpoch): Promise<void> {
  if (occupiedCaptureSlots() + pendingCaptureTasks.size >= MAX_CONCURRENT_CAPTURE_TASKS) return;
  let cursor: CaptureJobCursor | undefined;
  for (;;) {
    const job = await nextCaptureJob(cursor);
    if (schedulerEpoch !== captureSchedulerEpoch) return;
    if (!job) return;
    cursor = { createdAt: job.createdAt, id: job.id };
    if (failedCaptureTaskIds.has(job.id)
      || activeCaptureTaskGenerations.has(job.id) || pendingCaptureTasks.has(job.id)) continue;
    scheduleCaptureTask({ id: job.id, runId: job.runId, provider: job.provider });
    if (occupiedCaptureSlots() + pendingCaptureTasks.size >= MAX_CONCURRENT_CAPTURE_TASKS) return;
  }
}

function requestCaptureQueueScan(): void {
  captureScanRequested = true;
  if (captureScanPromise) return;
  const schedulerEpoch = captureSchedulerEpoch;
  const worker = (async () => {
    while (schedulerEpoch === captureSchedulerEpoch && captureScanRequested) {
      captureScanRequested = false;
      await processCaptureQueuePass(schedulerEpoch);
    }
  })();
  let tracked: Promise<void>;
  tracked = worker.catch((error) => {
    trace('capture.scan_failed', {}, error);
  }).finally(() => {
    if (schedulerEpoch !== captureSchedulerEpoch) return;
    if (captureScanPromise === tracked) captureScanPromise = undefined;
    if (captureScanRequested) requestCaptureQueueScan();
  });
  captureScanPromise = tracked;
}

async function waitForCaptureQueueIdle(): Promise<void> {
  requestCaptureQueueScan();
  for (;;) {
    startPendingCaptureTasks();
    const scan = captureScanPromise;
    if (scan) await scan;
    const work = [...activeCaptureTasks.values(), ...backgroundSettlements];
    if (work.length) await Promise.all(work);
    if (!captureScanPromise && activeCaptureTasks.size === 0 && backgroundSettlements.size === 0
      && pendingCaptureTasks.size === 0 && !captureScanRequested) return saves.idle();
  }
}

async function processCaptureQueue(): Promise<void> {
  await waitForCaptureQueueIdle();
}

async function queueCapture(
  request: Extract<RuntimeRequest, { type: 'content:capture' }>,
  sender: Browser.runtime.MessageSender = {},
): Promise<Run> {
  const id = captureId(request.runId, request.provider);
  let run: Run;
  try {
    run = await withCaptureAndRunLock(request.runId, request.provider, async () => {
      const existingJob = await getJob(id);
      const job: CaptureJob = {
        id,
        runId: request.runId,
        provider: request.provider,
        conversationKey: request.conversationKey,
        tabId: 0,
        state: 'queued',
        createdAt: Date.now(),
        attempts: 0,
        domMarkdown: request.domMarkdown,
        domCitations: request.domCitations,
        researchTrail: request.researchTrail,
        title: request.title,
        copyControlObserved: request.copyControlObserved,
        domOnly: request.domOnly === true ? true : undefined,
        sourceWarnings: request.sourceWarnings?.length ? request.sourceWarnings : undefined,
      };
      // The DB validator fills the tab ID from the same run version it commits.
      return acceptCaptureJob(job, (storedRun) => {
        if (!storedRun) throw new CoordinatorRequestError('Run not found for capture.', 'run_not_found');
        const provider = storedRun.providerRuns[request.provider];
        if (!provider) throw new CoordinatorRequestError('Provider run not found for capture.', 'run_not_found');
        const verifiedPage = verifyContentPage(provider, sender, request.conversationKey);
        if (submissionIsUnverified(provider) && !existingJob) {
          throw new CoordinatorRequestError('Provider submission has not been verified.', 'invalid_transition', providerSnapshot(provider));
        }
        validateProviderTransition(provider, 'capturing');
        const existingConversationKey = normalizeConversationKey(existingJob?.conversationKey, request.provider);
        if (existingConversationKey && (!verifiedPage.conversationKey
          || !conversationKeysMatch(existingConversationKey, verifiedPage.conversationKey, request.provider))) {
          throw new CoordinatorRequestError(
            'Capture rejected because the queued job belongs to a different conversation.',
            'conversation_mismatch',
            providerSnapshot(provider),
          );
        }
        const verifiedConversationKey = verifiedPage.conversationKey ?? existingConversationKey;
        provider.conversationKey = verifiedConversationKey;
        job.tabId = provider.tabId;
        job.conversationKey = verifiedConversationKey;
        provider.status = 'capturing';
        provider.statusDetail = undefined;
        provider.geminiReportAwaiting = undefined;
        clearCaptureRecovery(provider);
        storedRun.status = deriveRunStatus(storedRun);
        return storedRun;
      });
    });
  } catch (error) {
    if (!(error instanceof CaptureJobReviewRequiredError)) throw error;
    const storedRun = await getRun(request.runId);
    const providerRun = storedRun?.providerRuns[request.provider];
    await broadcastRuns();
    throw new CoordinatorRequestError(
      error.message,
      'capture_review_required',
      providerRun ? providerSnapshot(providerRun) : undefined,
    );
  }
  trace('capture.accept', { runId: request.runId, provider: request.provider });
  void broadcastRuns();
  failedCaptureTaskIds.delete(id);
  requestCaptureQueueScan();
  return run;
}

async function maybeFinalize(runId: string): Promise<boolean> {
  const { run, value: finished } = await mutateStoredRun(runId, (current) => {
    const providers = Object.values(current.providerRuns);
    if (current.completedAt !== undefined || !providers.length
      || providers.some((item) => !isTerminalProviderStatus(item.status) || item.captureRecoveryInProgress)) return false;
    current.status = 'complete';
    current.completedAt = Date.now();
    return true;
  });
  if (!finished) return false;
  trace('run.complete', { runId, elapsedMs: run.completedAt! - run.createdAt });
  const providers = Object.values(run.providerRuns);
  const ready = providers.filter((item) => item.captureId).length;
  void createPlatform().notify(`run:${run.id}`, 'Research complete',
    `${ready} of ${providers.length} reports ready to copy. Check file progress in history.`)
    .catch((error) => trace('notification.failure', { runId }, error));
  if (run.tabGroupId !== undefined && run.browserSessionId === await getBrowserSessionId()) {
    void browser.tabGroups.update(run.tabGroupId, { collapsed: true }).catch(() => undefined);
  }
  return true;
}

async function settleProvider(runId: string, provider: ProviderId, notifyComplete = false): Promise<void> {
  const current = await getRun(runId);
  const item = current?.providerRuns[provider];
  if (!item) return;
  if (item.delivery?.state === 'queued') {
    trace('save.queued', { runId, provider, attemptId: item.delivery.attemptId });
    void saves.schedule(item.delivery.attemptId);
  }
  if (isTerminalProviderStatus(item.status)) {
    if (current.browserSessionId === await getBrowserSessionId()) {
      void sendTabEvent(item.tabId, { type: 'content:stop', runId }).catch(() => undefined);
    }
    if (notifyComplete && item.captureId) {
      void createPlatform().notify(`complete:${runId}:${provider}`, `${ADAPTERS[provider].label} finished`,
        'The normalized report is ready.').catch((error) => trace('notification.failure', { runId, provider }, error));
    }
  }
  try { await maybeFinalize(runId); }
  finally { await broadcastRuns(); }
}

function trackSettlement(work: Promise<void>, runId: string, provider?: ProviderId): void {
  const tracked: Promise<void> = work
    .catch((error) => trace('run.settlement_failed', { runId, provider }, error))
    .finally(() => { backgroundSettlements.delete(tracked); });
  backgroundSettlements.add(tracked);
}

function startSettlement(runId: string, provider: ProviderId, notifyComplete = false): void {
  trackSettlement(settleProvider(runId, provider, notifyComplete), runId, provider);
}

function startFinalization(runId: string): void {
  trackSettlement((async () => {
    if (await maybeFinalize(runId)) await broadcastRuns();
  })(), runId);
}

async function waitForBackgroundSettlements(): Promise<void> {
  while (backgroundSettlements.size) await Promise.all(backgroundSettlements);
  await saves.idle();
}

async function markCaptureJobTabUnavailable(runId: string, provider: ProviderId, explicitEnd = false): Promise<boolean> {
  const id = captureId(runId, provider);
  return serializeCapture(id, async () => {
    const job = await getJob(id);
    if (!job || job.state === 'paused' || job.state === 'orphaned') return false;
    if (!explicitEnd && job.tabUnavailable && !job.deferredForNavigation) return true;
    job.tabUnavailable = true;
    job.deferredForNavigation = undefined;
    job.deferredAt = undefined;
    job.state = 'queued';
    job.leasedAt = undefined;
    job.leaseToken = undefined;
    await putJob(job);
    // Only cancel once the requeue is durable, or a failed write would lose both.
    trace('capture.requeue', { runId, provider });
    if (explicitEnd || !failedCaptureTaskIds.has(id)) scheduleCaptureTask({ id, runId, provider }, true);
    return true;
  });
}

async function unblockNavigationDeferredCapture(runId: string, provider: ProviderId): Promise<boolean> {
  const id = captureId(runId, provider);
  return serializeCapture(id, async () => {
    const job = await getJob(id);
    if (!job?.deferredForNavigation) return false;
    job.deferredForNavigation = undefined;
    job.deferredAt = undefined;
    job.state = 'queued';
    job.leasedAt = undefined;
    job.leaseToken = undefined;
    await putJob(job);
    return true;
  });
}

async function endProvider(runId: string, provider: ProviderId, allowFinished = false): Promise<void> {
  const existing = await getRun(runId);
  const existingProvider = existing?.providerRuns[provider];
  if (!existing || !existingProvider) throw new Error('Provider run not found.');
  const currentSession = existing.browserSessionId === await getBrowserSessionId();
  if (isTerminalProviderStatus(existingProvider.status)) {
    if (allowFinished && currentSession) {
      await sendTabEvent(existingProvider.tabId, { type: 'content:stop', runId }).catch(() => undefined);
      return;
    }
    if (allowFinished) return;
    throw new CoordinatorRequestError('Provider run has ended.', 'provider_terminal', providerSnapshot(existingProvider));
  }
  if (await markCaptureJobTabUnavailable(runId, provider, true)) {
    if (currentSession) void sendTabEvent(existingProvider.tabId, { type: 'content:stop', runId }).catch(() => undefined);
    requestCaptureQueueScan();
    return;
  }
  const { value: ended } = await mutateStoredRun(runId, (storedRun) => {
    const providerRun = storedRun.providerRuns[provider];
    if (!providerRun) throw new Error('Provider run not found.');
    if (isTerminalProviderStatus(providerRun.status)) return false;
    assertTransition(providerRun.status, 'abandoned');
    providerRun.status = 'abandoned';
    providerRun.statusDetail = 'Ended by the user.';
    providerRun.completedAt ??= Date.now();
    storedRun.status = deriveRunStatus(storedRun);
    return true;
  });
  if (!ended) return;
  await settleProvider(runId, provider);
}

function isProviderAuthenticationUrl(url: string | undefined, provider: ProviderId): boolean {
  if (!url) return false;
  try { return ADAPTERS[provider].authenticationOrigins?.includes(new URL(url).origin) ?? false; }
  catch { return false; }
}

async function recordReconcileCheck(runId: string, provider: ProviderId, valid: boolean): Promise<Run> {
  return (await mutateStoredRun(runId, (run) => {
    const providerRun = run.providerRuns[provider];
    if (!providerRun || isTerminalProviderStatus(providerRun.status)) return;
    if (valid) {
      providerRun.reconcileFailureCount = undefined;
      return;
    }
    providerRun.reconcileFailureCount = (providerRun.reconcileFailureCount ?? 0) + 1;
    if (providerRun.reconcileFailureCount < 3) return;
    assertTransition(providerRun.status, 'interrupted');
    providerRun.status = 'interrupted';
    providerRun.statusDetail = 'Provider tab was unavailable or away from its provider for three checks.';
    providerRun.completedAt ??= Date.now();
    run.status = deriveRunStatus(run);
  })).run;
}

async function resumeProviderAfterRecoveryRemoval(
  runInput: Run,
  provider: ProviderId,
  restoreFailedCapture: boolean,
): Promise<boolean> {
  if (runInput.browserSessionId !== await getBrowserSessionId()) return false;
  const providerInput = runInput.providerRuns[provider];
  if (!providerInput || (await classifyOwnedProviderTab(providerInput)).kind !== 'original') return false;
  let run = runInput;
  if (restoreFailedCapture) {
    const updated = await mutateStoredRun(runInput.id, (storedRun) => {
      const current = storedRun.providerRuns[provider];
      if (!current || current.status !== 'failed'
        || current.captureRecoveryPending || current.captureRecoveryInProgress || current.captureReviewPending) return false;
      current.status = 'capturing';
      current.statusDetail = 'Retained report recovery was cleared; monitoring resumed.';
      current.completedAt = undefined;
      // Both describe the failure file, not the provider that is running again.
      current.delivery = undefined;
      current.saveReceipt = undefined;
      storedRun.status = deriveRunStatus(storedRun);
      return true;
    });
    run = updated.run;
  }
  const current = run.providerRuns[provider];
  if (!current || isTerminalProviderStatus(current.status)) return false;
  await startContent(run, provider, true);
  return true;
}

async function reconcileCaptureRecoveryRecords(
  runId: string,
  provider: ProviderId,
): Promise<{ changed: boolean }> {
  const id = captureId(runId, provider);
  let recovery: CaptureRecoveryInspection | CaptureRecoveryNormalization = await inspectCaptureRecovery(id, runId, provider);
  if (recovery.normalizationNeeded) {
    recovery = await withCaptureAndRunLock(runId, provider, () => normalizeCaptureRecovery(id, runId, provider));
  }
  if (recovery.kind === 'saved_capture') {
    if (!failedCaptureTaskIds.has(id)) scheduleCaptureTask({ id, runId, provider });
    return { changed: 'changed' in recovery ? recovery.changed : false };
  }
  if ('settlementRequired' in recovery && recovery.settlementRequired) startSettlement(runId, provider);
  if (recovery.kind === 'usable_job' && recovery.job.state !== 'paused') requestCaptureQueueScan();
  if (recovery.kind !== 'missing_owner' && 'resumeRecommended' in recovery && recovery.resumeRecommended) {
    await resumeProviderAfterRecoveryRemoval(recovery.run, provider, true);
  }
  return { changed: 'changed' in recovery ? recovery.changed : false };
}

async function reconcileRuns(): Promise<void> {
  if (reconcileWorkerRunning) return;
  reconcileWorkerRunning = true;
  failedCaptureTaskIds.clear();
  try {
    await saves.resume().catch((error) => trace('save.worker_failed', {}, error));
    const browserSessionId = await getBrowserSessionId();
    const pendingRuns = await listRuns();
    const pausedJobIds = new Set(await listPausedCaptureJobIds());
    let recoveryChanged = false;
    for (const snapshot of pendingRuns) for (const providerRun of Object.values(snapshot.providerRuns)) {
      const id = captureId(snapshot.id, providerRun.provider);
      const paused = pausedJobIds.has(id);
      if (paused || providerRun.captureRecoveryPending || providerRun.captureRecoveryInProgress
        || providerRun.captureReviewPending) {
        try {
          const result = await reconcileCaptureRecoveryRecords(snapshot.id, providerRun.provider);
          recoveryChanged ||= result.changed;
        }
        catch (error) { trace('sweep.failure', { runId: snapshot.id, provider: providerRun.provider }, error); }
      }
    }
    if (recoveryChanged) {
      await broadcastRuns();
    }
    const runs = await listRuns();
    setKnownRunTabs(runs);
    for (const snapshot of runs) {
      for (const providerRun of Object.values(snapshot.providerRuns)) {
        if (isTerminalProviderStatus(providerRun.status) || providerRun.captureRecoveryInProgress
          || (providerRun.captureReviewPending && snapshot.browserSessionId === browserSessionId)) continue;
        try {
          if (snapshot.browserSessionId !== browserSessionId) {
            const id = captureId(snapshot.id, providerRun.provider);
            const recovery = await inspectCaptureRecovery(id, snapshot.id, providerRun.provider);
            if (recovery.kind === 'saved_capture') {
              if (!failedCaptureTaskIds.has(id)) scheduleCaptureTask({ id, runId: snapshot.id, provider: providerRun.provider });
              continue;
            }
            const captureQueued = await markCaptureJobTabUnavailable(snapshot.id, providerRun.provider);
            const { run: reconciledRun } = await mutateStoredRun(snapshot.id, (storedRun) => {
              const currentProviderRun = storedRun.providerRuns[providerRun.provider];
              if (!currentProviderRun || isTerminalProviderStatus(currentProviderRun.status)) return;
              if (captureQueued) {
                currentProviderRun.status = 'capturing';
                currentProviderRun.statusDetail = 'Saving a detected report after browser restart.';
                currentProviderRun.completedAt = undefined;
              } else {
                currentProviderRun.status = 'interrupted';
                currentProviderRun.statusDetail = 'Browser restarted before completion.';
                currentProviderRun.completedAt ??= Date.now();
              }
              storedRun.status = deriveRunStatus(storedRun);
            });
            if (isTerminalProviderStatus(reconciledRun.providerRuns[providerRun.provider]!.status)) {
              startSettlement(snapshot.id, providerRun.provider);
            }
            continue;
          }
          const page = await classifyOwnedProviderTab(providerRun);
          const providerPage = page.kind === 'original';
          const valid = providerPage || page.kind === 'recoverable';
          if (page.kind === 'recoverable' && providerRun.detachedAt === undefined) {
            await mutateStoredRun(snapshot.id, (storedRun) => {
              const current = storedRun.providerRuns[providerRun.provider];
              if (!current || isTerminalProviderStatus(current.status)) return;
              assertTransition(current.status, 'manual_required');
              rememberDetachedSetupPhase(current);
              current.status = 'manual_required';
              current.statusDetail = `Return to the original ${ADAPTERS[providerRun.provider].label} conversation to continue monitoring.`;
              current.detachedAt = Date.now();
              storedRun.status = deriveRunStatus(storedRun);
            });
          }
          if (!valid && page.kind === 'unavailable'
            && await markCaptureJobTabUnavailable(snapshot.id, providerRun.provider)) continue;
          if (page.kind === 'different_conversation' || page.kind === 'external') {
            await unblockNavigationDeferredCapture(snapshot.id, providerRun.provider);
          }
          const checkedRun = await recordReconcileCheck(snapshot.id, providerRun.provider, valid);
          const checkedProviderRun = checkedRun.providerRuns[providerRun.provider];
          if (checkedProviderRun && isTerminalProviderStatus(checkedProviderRun.status)) {
            startSettlement(snapshot.id, providerRun.provider);
          }
          if (providerPage && checkedProviderRun && !isTerminalProviderStatus(checkedProviderRun.status)) {
            let currentRun = checkedRun;
            if (checkedProviderRun.detachedAt !== undefined) {
              currentRun = await restoreDetachedSetupPhase(snapshot.id, providerRun.provider, page.atEntry);
            }
            await unblockNavigationDeferredCapture(snapshot.id, providerRun.provider);
            await attachProvider(currentRun, providerRun.provider);
          }
        } catch (error) {
          trace('sweep.failure', { runId: snapshot.id, provider: providerRun.provider }, error);
        }
      }
    }
    await pruneExpiredRedirects().catch((error) => console.error('Could not prune expired redirects.', errorKind(error)));
    for (const snapshot of runs) {
      if (snapshot.completedAt === undefined && Object.values(snapshot.providerRuns).every((item) => isTerminalProviderStatus(item.status))) {
        startFinalization(snapshot.id);
      }
    }
    await broadcastRuns(runs);
  } catch (error) {
    trace('sweep.failure', {}, error);
  } finally {
    requestCaptureQueueScan();
    reconcileWorkerRunning = false;
  }
}

async function interruptRemovedTab(tabId: number): Promise<void> {
  const runs = await listRuns();
  const matches = runs.flatMap((run) => Object.values(run.providerRuns)
    .filter((providerRun) => providerRun.tabId === tabId && !isTerminalProviderStatus(providerRun.status))
    .map((providerRun) => ({ runId: run.id, provider: providerRun.provider })));
  let changed = false;
  for (const match of matches) {
    if (await markCaptureJobTabUnavailable(match.runId, match.provider)) {
      changed = true;
      continue;
    }
    const { value: interrupted } = await mutateStoredRun(match.runId, (storedRun) => {
      const providerRun = storedRun.providerRuns[match.provider];
      if (!providerRun || isTerminalProviderStatus(providerRun.status)) return false;
      assertTransition(providerRun.status, 'interrupted');
      providerRun.status = 'interrupted';
      providerRun.statusDetail = 'Provider tab was closed.';
      providerRun.completedAt ??= Date.now();
      storedRun.status = deriveRunStatus(storedRun);
      return true;
    });
    if (!interrupted) continue;
    changed = true;
    await settleProvider(match.runId, match.provider);
  }
  requestCaptureQueueScan();
  if (changed) await broadcastRuns();
}

/** Finds the run that owns a research card. `waiting` covers states that can still clear. */
async function resolveChatGptCard(sender: Browser.runtime.MessageSender) {
  const tabId = sender.tab?.id;
  const { frameId } = sender;
  if (tabId === undefined || !frameId || !isChatGptPlanUrl(sender.url)) return 'denied';
  const sessionId = await getBrowserSessionId();
  const run = (await listRuns()).find((item) => item.browserSessionId === sessionId && item.providerRuns.chatgpt?.tabId === tabId);
  const provider = run?.providerRuns.chatgpt;
  if (!run || !provider || isTerminalProviderStatus(provider.status)) return 'denied';
  if (provider.submission === 'fresh_run_required') return 'denied';
  if (submissionIsUnverified(provider)) return 'waiting';
  const page = classifyProviderPage(sender.tab?.url ?? '', 'chatgpt');
  if (page.kind !== 'conversation' || (sender.documentLifecycle && sender.documentLifecycle !== 'active')
    || (provider.conversationKey && !conversationKeysMatch(provider.conversationKey, page.key, 'chatgpt'))) return 'waiting';
  return { run, provider, tabId, frameId, conversationKey: page.key };
}

type OwnedChatGptCard = Exclude<Awaited<ReturnType<typeof resolveChatGptCard>>, string>;

/** Cards share one address, so the page names its latest card and that card must recognize the name. */
async function isLatestChatGptCard({ run, tabId, frameId, conversationKey }: OwnedChatGptCard): Promise<boolean> {
  const ask = (event: BackgroundEvent, target: number): Promise<unknown> => (
    browser.tabs.sendMessage(tabId, event, { frameId: target }).catch(() => undefined));
  const token = await ask({ type: 'chatgpt:check-plan-owner', runId: run.id, conversationKey }, 0);
  return typeof token === 'string' && await ask({ type: 'chatgpt:confirm-card', token }, frameId) === true;
}

async function authorizeChatGptPlanStart(sender: Browser.runtime.MessageSender): Promise<'start' | 'waiting' | 'denied'> {
  const card = await resolveChatGptCard(sender);
  if (typeof card === 'string') return card;
  if (card.provider.chatgptPlanStartAuthorized) return 'denied';
  if (!await isLatestChatGptCard(card)) return 'waiting';
  const { run, tabId, conversationKey } = card;
  const { value } = await mutateStoredRun<'start' | 'waiting' | 'denied'>(run.id, (current) => {
    const provider = current.providerRuns.chatgpt;
    if (!provider || provider.tabId !== tabId || provider.chatgptPlanStartAuthorized || isTerminalProviderStatus(provider.status)) return 'denied';
    if (submissionIsUnverified(provider) || provider.detachedAt !== undefined || !['submitting', 'researching', 'awaiting_user'].includes(provider.status)
      || (provider.conversationKey && !conversationKeysMatch(provider.conversationKey, conversationKey, 'chatgpt'))) return 'waiting';
    provider.conversationKey = conversationKey;
    provider.chatgptPlanStartAuthorized = true;
    if (provider.status === 'submitting' || provider.status === 'awaiting_user') {
      provider.status = 'researching';
      provider.statusDetail = undefined;
      provider.submittedAt ??= Date.now();
      current.status = deriveRunStatus(current);
    }
    return 'start';
  });
  if (value === 'start') void broadcastRuns();
  return value;
}

async function checkChatGptReportOwner(sender: Browser.runtime.MessageSender) {
  const card = await resolveChatGptCard(sender);
  if (typeof card === 'string') return { status: card } as const;
  const { provider, tabId, conversationKey } = card;
  if (provider.status === 'capturing') return { status: 'accepted' } as const;
  if (provider.detachedAt !== undefined || isSetupProviderStatus(provider.status)
    || (provider.status === 'manual_required' && provider.submittedAt === undefined)
    || !await isLatestChatGptCard(card)) return { status: 'waiting' } as const;
  const tab = await browser.tabs.get(tabId).catch(() => undefined);
  if (!tab?.url || !conversationKeysMatch(tab.url, conversationKey, 'chatgpt')) return { status: 'waiting' } as const;
  return { ...card, status: 'ready', tab } as const;
}

async function captureChatGptPlanReport(
  report: Extract<RuntimeRequest, { type: 'chatgpt:completed-plan-report' }>,
  sender: Browser.runtime.MessageSender,
): Promise<'accepted' | 'waiting' | 'denied'> {
  const owner = await checkChatGptReportOwner(sender);
  if (owner.status !== 'ready') return owner.status;
  const { tab, run, provider, conversationKey } = owner;
  // The embedding page attested that the sandbox frame belongs to this run.
  const verifiedSender = { ...sender, tab, url: tab.url, frameId: 0 };
  try {
    if (provider.status === 'submitting') {
      await mutateProvider(run.id, 'chatgpt', 'researching', undefined, undefined, undefined, conversationKey, verifiedSender);
    }
    await queueCapture({ ...report, type: 'content:capture', runId: run.id, provider: 'chatgpt', conversationKey, domOnly: true }, verifiedSender);
    return 'accepted';
  } catch (error) {
    if (!(error instanceof CoordinatorRequestError)) throw error;
    return ['provider_terminal', 'run_not_found', 'capture_review_required'].includes(error.code) ? 'denied' : 'waiting';
  }
}

async function handleRequest(message: RuntimeRequest, sender: Browser.runtime.MessageSender): Promise<RuntimeResponse> {
  if (handleOffscreenResponse(message)) return { ok: true };
  try {
    switch (message.type) {
      case 'chatgpt:check-plan-start': return { ok: true, chatgptPlan: await authorizeChatGptPlanStart(sender) };
      case 'chatgpt:check-plan-report': return { ok: true, chatgptReport: (await checkChatGptReportOwner(sender)).status };
      case 'chatgpt:completed-plan-report': return { ok: true, chatgptReport: await captureChatGptPlanReport(message, sender) };
      case 'runs:list': return { ok: true, runs: await listRuns() };
      case 'run:start': return { ok: true, run: await createRun(message.query, message.windowId) };
      case 'run:rerun': {
        const prior = await getRun(message.runId);
        if (!prior) throw new Error('Run not found.');
        return { ok: true, run: await createRun(prior.query, prior.windowId) };
      }
      case 'run:end': {
        const run = await getRun(message.runId);
        if (!run) throw new Error('Run not found.');
        for (const providerRun of Object.values(run.providerRuns)) {
          await endProvider(run.id, providerRun.provider, true);
        }
        return { ok: true };
      }
      case 'provider:end': await endProvider(message.runId, message.provider); return { ok: true };
      case 'provider:focus': {
        const run = await getRun(message.runId);
        const providerRun = run?.providerRuns[message.provider];
        if (!run || !providerRun) throw new Error('Provider run not found.');
        await browser.windows.update(run.windowId, { focused: true });
        await browser.tabs.update(providerRun.tabId, { active: true });
        return { ok: true };
      }
      case 'provider:copy': {
        const run = await getRun(message.runId);
        const providerRun = run?.providerRuns[message.provider];
        const capture = await getCapture(providerRun?.captureId);
        if (!run || !providerRun || !capture) throw new Error('No captured report is available.');
        const settings = await loadSettings();
        await withClipboardLock(() => createPlatform().writeClipboard(
          buildArtifact(run, providerRun, capture, { includeSourceSnippets: settings.includeSourceSnippets }),
        ));
        await mutateStoredRun(run.id, (storedRun) => {
          const storedProviderRun = storedRun.providerRuns[message.provider];
          if (storedProviderRun) storedProviderRun.copiedAt = Date.now();
        });
        await broadcastRuns(); return { ok: true };
      }
      case 'provider:copy-current':
      case 'provider:download-current': {
        const run = await getRun(message.runId);
        const providerRun = run?.providerRuns[message.provider];
        if (!run || !providerRun) throw new Error('Provider run not found.');
        if (run.browserSessionId !== await getBrowserSessionId()) {
          throw new CoordinatorRequestError('The provider tab belongs to a previous browser session.', 'conversation_mismatch');
        }
        const conversationKey = normalizeConversationKey(providerRun.conversationKey, message.provider);
        if (providerRun.conversationKey !== undefined && conversationKey === undefined) {
          throw new CoordinatorRequestError(
            'This run has an unrecognized legacy conversation identity.',
            'conversation_mismatch',
            providerSnapshot(providerRun),
          );
        }
        const exportResponse = message.type === 'provider:copy-current' ? copyCurrentResponse : downloadCurrentResponse;
        // An unverified run has no chat of its own, so export the one that its tab shows.
        await exportResponse(providerRun.tabId, message.provider,
          submissionIsUnverified(providerRun) ? undefined : { runId: run.id, conversationKey });
        return { ok: true };
      }
      case 'provider:save':
        await saves.change(message.runId, message.provider, 'save', message.attemptId);
        return { ok: true };
      case 'provider:resolve-save':
        await saves.change(message.runId, message.provider, message.action, message.attemptId);
        return { ok: true };
      case 'diagnostics:read': return { ok: true, diagnostics: await readDiagnostics() };
      case 'diagnostics:check-launch':
        if (sender.url !== browser.runtime.getURL('/sidepanel.html')) return { ok: false, error: 'Open Local diagnostics to test a provider.' };
        return { ok: true, launchCheck: await runLaunchCheck(message.provider, message.useExistingDraft === true) };
      case 'diagnostics:clear':
        await (await db()).clear('diagnostics');
        return { ok: true };
      case 'provider:retry-capture': {
        await retryPausedCapture(message.runId, message.provider);
        return { ok: true };
      }
      case 'provider:copy-retained-job': {
        const report = (await inspectCaptureJob(captureId(message.runId, message.provider))).retainedReport;
        if (!report) throw new CoordinatorRequestError('No blocked retained report is available.', 'invalid_transition');
        await withClipboardLock(() => createPlatform().writeClipboard(report));
        return { ok: true };
      }
      case 'provider:discard-blocked-job': {
        const id = captureId(message.runId, message.provider);
        const discarded = await withCaptureAndRunLock(message.runId, message.provider, () => (
          discardBlockedCaptureJob(id, message.runId, message.provider)
        ));
        if (discarded.outcome === 'state_changed') {
          await reconcileCaptureRecoveryRecords(message.runId, message.provider);
          await broadcastRuns();
          return { ok: true };
        }
        await resumeProviderAfterRecoveryRemoval(discarded.run, message.provider, discarded.resumeRecommended);
        await broadcastRuns();
        return { ok: true };
      }
      case 'content:hello': {
        const tabId = sender.tab?.id;
        if (tabId !== undefined) {
          const runs = await listRuns();
          const browserSessionId = await getBrowserSessionId();
          const run = runs.find((candidate) => candidate.browserSessionId === browserSessionId
            && candidate.providerRuns[message.provider]?.tabId === tabId);
          const providerRun = run?.providerRuns[message.provider];
          if (run && providerRun) {
            const senderUrl = sender.url ?? sender.tab?.url;
            const page = senderUrl ? classifyProviderPage(senderUrl, message.provider) : { kind: 'unsupported' } as const;
            const original = (page.kind === 'entry' && providerRun.conversationKey === undefined)
              || (page.kind === 'conversation' && (!providerRun.conversationKey
                || conversationKeysMatch(providerRun.conversationKey, page.key, message.provider)));
            const restored = original && providerRun.detachedAt !== undefined
              ? await restoreDetachedSetupPhase(run.id, message.provider, page.kind === 'entry') : run;
            if (restored !== run) await broadcastRuns();
            void attachProvider(restored, message.provider);
          }
        }
        return { ok: true };
      }
      case 'content:state': {
        const run = await mutateProvider(
          message.runId, message.provider, message.status, message.detail,
          message.submittedAt, message.reason, message.conversationKey, sender, message.grokExpert, message.geminiReportAwaiting,
        );
        return { ok: true, providerState: providerSnapshot(run.providerRuns[message.provider]!) };
      }
      case 'content:launch-trace': {
        const run = await getRun(message.runId);
        const tabId = sender.tab?.id;
        if (tabId === undefined || run?.providerRuns[message.provider]?.tabId !== tabId
          || sender.frameId !== 0 || !isProviderUrl(sender.url ?? sender.tab?.url, message.provider)) {
          return { ok: false, error: 'The launch trace did not come from the run’s provider tab.' };
        }
        await traceLaunch(message.runId, message.provider, false, message.steps);
        return { ok: true };
      }
      case 'content:capture': {
        const run = await queueCapture(message, sender);
        return { ok: true, providerState: providerSnapshot(run.providerRuns[message.provider]!) };
      }
      case 'capture:clipboard-read':
      case 'capture:clipboard-write':
      case 'download:blob-create':
      case 'download:blob-revoke':
      case 'capture:offscreen-result': return { ok: true };
    }
  } catch (error) {
    if ('runId' in message && 'provider' in message && !(error instanceof CoordinatorRequestError)) {
      trace('request.failure', { runId: message.runId, provider: message.provider }, error);
    }
    return errorResponse(error);
  }
}

export function startCoordinator(): void {
  const platform = createPlatform();
  const action = (browser.action ?? (browser as unknown as { browserAction: typeof browser.action }).browserAction);
  void platform.configurePanelAction();
  void registerCopyCurrentContextMenu();
  browser.runtime.onInstalled.addListener(() => { void registerCopyCurrentContextMenu(); });
  browser.downloads.onChanged.addListener((delta) => {
    const state = delta.state?.current;
    if (state === 'complete' || state === 'interrupted') {
      void saves.resume(delta.id).catch((error) => trace('save.worker_failed', {}, error));
    }
  });
  browser.runtime.onStartup.addListener(() => { void reconcileRuns(); });
  browser.alarms.onAlarm.addListener((alarm) => { if (alarm.name === ALARM_NAME) void reconcileRuns(); });
  browser.runtime.onMessage.addListener((message: RuntimeRequest, sender) => handleRequest(message, sender));
  browser.omnibox.onInputChanged.addListener((text, suggest) => suggest([{ content: text, description: 'Deep research → ChatGPT, Claude, Gemini, Grok' }]));
  browser.omnibox.onInputEntered.addListener((query) => {
    void platform.openPanel(browser.windows.WINDOW_ID_CURRENT).catch(() => undefined);
    void createRun(query).catch(() => undefined);
  });
  action.onClicked.addListener((tab) => { void platform.openPanel(tab.windowId); });
  browser.contextMenus.onClicked.addListener((info, tab) => { void handleCopyCurrentContextMenu(info, tab); });
  browser.notifications.onClicked.addListener((id) => {
    if (id.startsWith('file:')) {
      void platform.openPanel(browser.windows.WINDOW_ID_CURRENT).catch(() => undefined);
      return;
    }
    const parts = id.split(':');
    if ((parts[0] === 'attention' || parts[0] === 'complete') && parts.length === 3) {
      void handleRequest({ type: 'provider:focus', runId: parts[1]!, provider: parts[2] as ProviderId }, {} as Browser.runtime.MessageSender);
    }
  });
  browser.tabs.onRemoved.addListener((tabId) => { void interruptRemovedTab(tabId); });
  browser.tabs.onActivated.addListener(({ tabId }) => { recordTabActivation(tabId); });
  void browser.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  void reconcileRuns();
}

export const coordinatorTestHooks = {
  clipboardCapture,
  startContent,
  launchInForeground,
  waitForProviderPage,
  queueCapture,
  getBrowserSessionId,
  handleRequest,
  serializeCapture,
  withRunLock,
  withCaptureAndRunLock,
  withClipboardLock,
  captureTail: (id: string) => captureMutationTails.get(id),
  occupiedCaptureSlots,
  mutateStoredRun,
  maybeFinalize,
  recordReconcileCheck,
  interruptRemovedTab,
  resolveCitationUrls,
  copyCurrentResponse,
  registerCopyCurrentContextMenu,
  handleCopyCurrentContextMenu,
  isProviderUrl,
  isProviderAuthenticationUrl,
  markExpectedTabActivation,
  recordTabActivation,
  setKnownRunTabs,
  processCaptureQueue,
  waitForCaptureQueueIdle,
  completeProviderCapture: async (...args: Parameters<typeof completeProviderCapture>) => {
    const completed = await completeProviderCapture(...args);
    await waitForBackgroundSettlements();
    return completed;
  },
  saves,
  reconcileCaptureRecoveryRecords,
  /** Reconciles once and waits for the saves it started; `sweepRuns` does not wait. */
  reconcileRuns: async () => {
    await reconcileRuns();
    await waitForBackgroundSettlements();
  },
  sweepRuns: reconcileRuns,
  resetBrowserSession: () => {
    captureSchedulerEpoch += 1;
    for (const controller of activeCaptureTaskControllers.values()) controller.abort();
    browserSessionIdPromise = undefined;
    fallbackBrowserSessionId = undefined;
    runMutationTails.clear();
    captureMutationTails.clear();
    saves.reset();
    broadcastTails.clear();
    clipboardMutationTails.clear();
    foregroundTails.clear();
    foregroundLaunches.clear();
    captureScanPromise = undefined;
    captureScanRequested = false;
    activeCaptureTasks.clear();
    activeCaptureTaskGenerations.clear();
    activeCaptureTaskControllers.clear();
    pendingCaptureTasks.clear();
    backgroundSettlements.clear();
    failedCaptureTaskIds.clear();
    contextMenuRegistrationTail = Promise.resolve();
  },
  getLastNonRunInteractionAt: () => lastNonRunInteractionAt,
};
