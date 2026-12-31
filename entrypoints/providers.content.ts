import { ADAPTERS, classifyProviderPage, conversationKeysMatch, GROK_EXPERT_OPTION, GROK_EXPERT_SELECTED, GROK_MODEL_PICKER, GROK_STOP_CONTROL, normalizeConversationKey, providerFromLocation, type ProviderAdapter, type ProviderPageIdentity, type SelectorChain } from '@/src/adapters';
import { tokenContainment } from '@/src/citations';
import { identifyChatGptCard, isChatGptPlanUrl } from '@/src/chatgpt-plan';
import { contentToMarkdown, createFinalResponseBaseline, createResponseSnapshot, domCitationCount, domCitationInventory, evaluateStableResponse, isClarifyingResponse, isNewFinalResponse, isProgressResponse, isQuotaResponse, mergeCitationInventories, normalizeActivityText, normalizeVisibleText, responseFingerprint, shouldOpenSourceToggle, sourceLinkInventory, sourceToggleState, visibleMessageText, type FinalResponseBaseline, type ResponseSnapshot, type StableResponseCandidate } from '@/src/dom-capture';
import { ContentMessageError, sendContentMessage } from '@/src/content-messaging';
import { PROGRESS_TRAILING_DURATION } from '@/src/durations';
import { CHATGPT_RESEARCH_MENTION, currentText, draftMatches, hasOtherDraft, injectQuery, submitWithEnter } from '@/src/injection';
import { collectLaunchSteps, grokExpertQuery, LAUNCH_CHECK_QUERY, LAUNCH_CHECK_TIMEOUT_MS, MODEL_RESTORE_TIMEOUT_MS, type LaunchCheckResult, type LaunchResearchMode, type LaunchStep, type RecordLaunchStep } from '@/src/launch-trace';
import type { BackgroundEvent, ContentStateReason, CurrentResponseSnapshot, ProviderSnapshot } from '@/src/messages';
import { findAll, findElement, findElementMatch, isEffectivelyHidden, isVisible } from '@/src/selectors';
import { captureGrokResearchTrail, captureGrokResponseSources, trailCitations } from '@/src/sources';
import { isSetupProviderStatus, submissionState } from '@/src/state';
import { isTerminalProviderStatus, type DomCitation, type ProviderRunStatus, type ProviderSubmission, type RunId } from '@/src/types';
import { ProviderReporter } from '@/src/provider-reporting';
import { ResponseControlIndex, isResponseControlActionable } from '@/src/response-controls';

interface ActiveRun {
  id: RunId;
  adapter: ProviderAdapter;
  baseQuery: string;
  submittedQuery: string;
  geminiAutoApprove: boolean;
  completionDebounceMs: number;
  status: ProviderRunStatus;
  submittedAt?: number;
  submission?: ProviderSubmission;
  researchTimedOutAt?: number;
  conversationKey?: string;
  reporter: ProviderReporter;
  stopped: boolean;
  abort: AbortController;
  captureInFlight: boolean;
  captureFailureCount: number;
  captureRetryAt: number;
  reportOpenFailures: number;
  geminiReportRetryTarget?: string;
  completionCandidate?: StableResponseCandidate;
  timeoutGraceUntil?: number;
  captureSent: boolean;
  finalResponseBaseline: FinalResponseBaseline;
  copyButtonBaseline: ReadonlySet<HTMLElement>;
  /** Setup that is still running. */
  automation?: Promise<void>;
  submissionAttempted: boolean;
  /** The research card that was on the page before Send. */
  cardBaseline: HTMLIFrameElement | null;
  userMessageBaseline: ReadonlySet<HTMLElement>;
  /**
   * Setup stopped without a Send. `detached`: the tab left the new chat. `retryable`: setup was blocked before it
   * tried to record a Send, so the coordinator may run it again. `required`: only the user may send.
   */
  manualSetup?: 'detached' | 'retryable' | 'required';
  timeoutActivity: TimeoutActivity;
  planApproval: PlanApprovalState;
  navigationReported: boolean;
}

interface PlanApprovalState {
  current?: PlanApprovalEpisode;
  guards: PlanResponseGuard[];
}

interface PlanApprovalEpisode {
  key: string;
  attempts: number;
  lastAttemptAt: number;
  confirmed: boolean;
  approvalIntent: boolean;
  autoApproveAllowed: boolean;
  absentSince?: number;
  rawText: string;
  element?: HTMLElement;
  responseGuard: PlanResponseGuard;
  progressBaseline?: string;
}

interface PlanResponseGuard {
  root: HTMLElement;
  activityText: string;
}

interface ActivitySignature {
  response?: string;
  progress?: string;
}

type TimeoutActivity =
  | { phase: 'hydrating' }
  | {
    phase: 'baseline';
    signature: ActivitySignature;
    responseArmed: boolean;
    responseStableSince: number;
  };

let active: ActiveRun | undefined;
let observer: MutationObserver | undefined;
let sweepTimer: number | undefined;
let inspectionTimer: number | undefined;
let planSnapshotBuildCount = 0;
let lastInspectionAt = 0;
let geminiReportReadTail = Promise.resolve();
const RESEARCH_TIMEOUT_MS = 45 * 60 * 1000;
const INSPECTION_THROTTLE_MS = 250;
const RESPONSE_VISIBILITY = { ignoreAncestorAriaHidden: true, ignoreAncestorOpacity: true } as const;
const HOVER_COPY_VISIBILITY = { allowTransparent: true, ignoreAncestorOpacity: true } as const;
const PAGE_QUOTA_REGION = '[role="alert"], [role="dialog"], dialog, [role="status"], [aria-live="assertive"], [aria-live="polite"]';
const PAGE_QUOTA_TERMINAL = /(?:\b(?:reached|hit|exceeded)\b.{0,120}\b(?:limit|quota)\b|\b(?:limit|quota)\b.{0,60}\b(?:reached|exceeded)\b)/i;
const USER_MESSAGE = '[data-message-author-role="user"], user-query, [data-test-id="user-query"], [data-testid*="user-message" i]';
const USER_MESSAGE_LABELS = [
  CHATGPT_RESEARCH_MENTION, '.sr-only', '.cdk-visually-hidden', '.visually-hidden',
  '[data-testid="deep-research-pill"]', '[data-test-id="deep-research-chip"]',
].join(', ');
const PAGE_QUOTA_EXCLUDED_REGION = `nav, aside, [role="navigation"], [contenteditable="true"], textarea, ${USER_MESSAGE}`;
const PLAN_APPENDED_REPORT_MIN_CHARS = 1000;
const MAX_REPORT_OPEN_ATTEMPTS = 3;
const EXPORT_TIMEOUT_MS = 15_000;
const SUBMISSION_TIMEOUT_MS = 15_000;
const CHAT_ALREADY_STARTED = 'A chat had already started in this tab and the run’s query could not be verified. Start a fresh run, or export this chat from the provider tab.';
const UNVERIFIED_SEND = 'The query could not be verified yet. The extension will keep watching this tab.';
const SEND_NOT_RECORDED = 'The Send could not be recorded, so the query was not sent. Check the draft and send it from the provider tab.';
const SETUP_TIMED_OUT = 'Automatic setup timed out. Check the provider tab before sending.';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertCurrent(run: ActiveRun): void {
  if (active !== run || run.stopped || run.captureSent) throw new Error('Provider run is no longer active.');
}

function hasVerifiedSubmission(run: ActiveRun): boolean {
  return run.submission === undefined || run.submission === 'confirmed';
}

function applyProviderState(run: ActiveRun, snapshot: ProviderSnapshot): void {
  if (active !== run || run.stopped || run.captureSent) return;
  run.status = snapshot.status;
  run.submittedAt = snapshot.submittedAt;
  run.submission = snapshot.submission ?? run.submission;
  if (run.submission === 'attempted' || run.submission === 'confirmed') run.submissionAttempted = true;
  run.researchTimedOutAt = snapshot.researchTimedOutAt;
  run.conversationKey = normalizeConversationKey(snapshot.conversationKey, run.adapter.id) ?? run.conversationKey;
  if (snapshot.researchTimedOutAt === undefined) {
    run.timeoutActivity = { phase: 'hydrating' };
    run.timeoutGraceUntil = undefined;
  }
  if (isTerminalProviderStatus(snapshot.status)) stopRun(run);
}

async function report(
  status: ProviderRunStatus, detail?: string, submittedAt?: number, reason?: ContentStateReason,
  options?: { grokExpert?: boolean; signal?: AbortSignal },
): Promise<void> {
  if (!active) return;
  const run = active;
  assertCurrent(run);
  const page = observeConversation(run);
  const conversationKey = page.kind === 'conversation' && (reason === 'submission_confirmed' || reason === 'fresh_run_required')
    ? page.key : run.conversationKey;
  const continuingResearch = run.status === 'researching' && run.researchTimedOutAt === undefined;
  const reportSubmittedAt = status === 'researching'
    ? submittedAt ?? (continuingResearch ? run.submittedAt : Date.now())
    : run.submittedAt;
  await run.reporter.report({
    type: 'content:state', runId: run.id, provider: run.adapter.id,
    status, detail, submittedAt: reportSubmittedAt, reason, conversationKey,
    ...(options?.grokExpert ? { grokExpert: true } : {}),
  }, options?.signal);
  if (reason === 'provider_navigation' || reason === 'automatic_send_blocked') {
    const page = classifyProviderPage(location.href, run.adapter.id);
    run.navigationReported = page.kind !== 'conversation'
      || Boolean(run.conversationKey && !conversationKeysMatch(run.conversationKey, page.key, run.adapter.id));
  } else if (status === 'researching') run.navigationReported = false;
  if (!isTerminalProviderStatus(status)) assertCurrent(run);
}

function requireFreshRun(run: ActiveRun): void {
  // Let the coordinator check whether the previous document recorded a Send.
  run.manualSetup = 'required';
  reportEventually('manual_required', CHAT_ALREADY_STARTED, undefined, 'fresh_run_required');
}

function reportEventually(status: ProviderRunStatus, detail?: string, submittedAt?: number, reason?: ContentStateReason): void {
  if (!active || active.stopped || active.captureSent) return;
  // Errors are reconciled by the per-run reporter; inspections don't log a
  // permanently rejected transition on every DOM mutation.
  void report(status, detail, submittedAt, reason).catch(() => undefined);
}

function reportTimeout(signature: ActivitySignature = {}): void {
  if (!active || active.researchTimedOutAt !== undefined) return;
  const now = Date.now();
  active.researchTimedOutAt = now;
  active.timeoutActivity = signature.response === undefined && signature.progress === undefined
    ? { phase: 'hydrating' }
    : { phase: 'baseline', signature, responseArmed: false, responseStableSince: now };
  reportEventually('manual_required', `${active.adapter.label} has not completed after 45 minutes. Check the provider tab.`, undefined, 'research_timeout');
}

function waitFor<T>(predicate: () => T | null, timeoutMs: number, signal = active?.abort.signal): Promise<T | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const immediate = predicate();
    if (immediate || timeoutMs === 0) return resolve(immediate);
    const started = Date.now();
    const localObserver = new MutationObserver(() => {
      const result = predicate();
      if (result) finish(result);
      else if (Date.now() - started >= timeoutMs) finish(null);
    });
    const poll = window.setInterval(() => {
      const result = predicate();
      if (result || Date.now() - started >= timeoutMs) finish(result);
    }, 250);
    function finish(result: T | null) {
      localObserver.disconnect();
      clearInterval(poll);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    }
    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });
    localObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  });
}

/** Waits for a result that stays the same for `quietMs`. After the time limit it returns the latest one. */
async function waitForSettled<T>(
  read: () => T | null, identify: (value: T) => unknown, quietMs: number, timeoutMs: number, signal: AbortSignal,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  let previous: unknown;
  let since = Date.now();
  for (;;) {
    const value = read();
    const current = value === null ? undefined : identify(value);
    if (current !== previous) {
      previous = current;
      since = Date.now();
    }
    if ((value !== null && Date.now() - since >= quietMs) || Date.now() >= deadline) return value;
    await delay(100);
    signal.throwIfAborted();
  }
}

const MENU_KEY_CODES = { ArrowDown: 40, ArrowRight: 39, ArrowLeft: 37, Escape: 27 } as const;

function pressMenuKey(element: HTMLElement, key: keyof typeof MENU_KEY_CODES): void {
  element.focus();
  element.dispatchEvent(new KeyboardEvent('keydown', {
    key, code: key, keyCode: MENU_KEY_CODES[key], bubbles: true, cancelable: true, composed: true,
  }));
}

async function openMenu<T>(trigger: HTMLElement, opened: () => T | null, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (trigger.getAttribute('aria-haspopup') === 'menu') {
    // Some menu triggers open on pointerdown and suppress the subsequent click.
    trigger.dispatchEvent(new PointerEvent('pointerdown', {
      button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true, composed: true,
    }));
    if (await waitFor(opened, 250, signal)) return;
    signal.throwIfAborted();
  }
  trigger.click();
  if (trigger.getAttribute('aria-haspopup') !== 'menu' || await waitFor(opened, 250, signal)) return;
  signal.throwIfAborted();
  pressMenuKey(trigger, 'ArrowDown');
}

function isMenuItem(element: HTMLElement): boolean {
  return element.getAttribute('role')?.startsWith('menuitem') === true || element.closest('[role="menu"]') !== null;
}

function isExpanded(element: HTMLElement | null | undefined): boolean {
  return element?.getAttribute('aria-expanded') === 'true';
}

/**
 * An open menu can hold focus, and items it leaves behind look like a mode that was cleared.
 * Returns whether the trigger reports the menu closed.
 */
async function closeMenu(trigger: () => HTMLElement | null, item: () => HTMLElement | null, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const closed = () => isExpanded(trigger()) || item() ? null : true;
  if (closed()) return true;
  pressMenuKey(item() ?? trigger()!, 'Escape');
  if (!await waitFor(closed, 300, signal)) {
    signal.throwIfAborted();
    if (isExpanded(trigger())) trigger()!.click();
    await waitFor(closed, 700, signal);
  }
  signal.throwIfAborted();
  return !isExpanded(trigger());
}

function researchMenu({ selectors }: ProviderAdapter) {
  const trigger = () => findElement(selectors.modeEntry);
  const listed = (chain?: SelectorChain) => {
    const match = chain ? findElementMatch(chain) : null;
    const entry = match && trigger();
    if (!match || match.element === entry) return null;
    // Some menus leave their items on the page after they close.
    return entry?.getAttribute('aria-expanded') === 'false' && isMenuItem(match.element) ? null : match;
  };
  const option = () => listed(selectors.modeOption);
  const submenu = () => listed(selectors.modeSubmenu);
  return {
    option,
    submenu,
    close: (signal: AbortSignal) => closeMenu(trigger, () => {
      const item = findElement(selectors.modeOption) ?? (selectors.modeSubmenu ? findElement(selectors.modeSubmenu) : null);
      return item && item !== trigger() && isMenuItem(item) ? item : null;
    }, signal),
  };
}

async function findResearchControl(
  adapter: ProviderAdapter, signal: AbortSignal, record: RecordLaunchStep, timeoutMs: number, confirmOnly = false,
) {
  const { selectors } = adapter;
  const { option, submenu } = researchMenu(adapter);
  const confirmed = () => findElementMatch(selectors.modeConfirmed);
  const findEntry = () => {
    if (!confirmOnly) return findElementMatch(selectors.modeEntry);
    // A plain toggle would turn research mode off, so only open something that reports a menu.
    const element = findAll(selectors.modeEntry).find((item) => item.hasAttribute('aria-haspopup') || item.hasAttribute('aria-expanded'));
    return element ? { element, selectorIndex: undefined } : null;
  };
  // Mode controls can appear after the composer does.
  if (!confirmOnly) await waitFor(() => findEntry() ?? option() ?? submenu() ?? confirmed(), timeoutMs, signal);
  signal.throwIfAborted();
  const entry = findEntry();
  record({ stage: 'modeEntry', outcome: entry ? 'found' : 'missing', selectorIndex: entry?.selectorIndex });
  if (entry && !isExpanded(entry.element) && !option() && !submenu()) {
    await openMenu(entry.element, () => option() ?? submenu() ?? (isExpanded(entry.element) ? entry : null), signal);
    record({ stage: 'modeEntry', outcome: 'opened', selectorIndex: entry.selectorIndex });
  }
  if (!entry && !option() && !submenu()) return { entry, choice: null, selected: confirmed() };
  let choice = await waitFor(() => confirmed() ?? option() ?? submenu(), timeoutMs, signal);
  signal.throwIfAborted();
  if (choice && choice.element === submenu()?.element) {
    pressMenuKey(choice.element, 'ArrowRight');
    record({ stage: 'modeSubmenu', outcome: 'opened', selectorIndex: choice.selectorIndex });
    choice = await waitFor(() => confirmed() ?? option(), timeoutMs, signal);
    signal.throwIfAborted();
  }
  return { entry, choice, selected: confirmed() };
}

const CHATGPT_EFFORT_SLIDER = '[role="menuitem"][data-reasoning-slider="true"]';
const CHATGPT_MODEL_LIST = '[role="menuitem"][data-model-picker-view-toggle="true"]';

/** Switches ChatGPT to Instant, which offers Deep research, and can put the original model back. */
function chatGptModelPicker(record: RecordLaunchStep) {
  const visible = (value: string) => findElement([{ kind: 'css', value }]);
  // An open picker can hide its own button, which still reports the current effort.
  const trigger = () => {
    const buttons = Array.from(document.querySelectorAll<HTMLElement>('button[data-selected-reasoning-effort]'))
      .filter((button) => /^select chatgpt model/i.test(button.getAttribute('aria-label') ?? ''));
    return buttons.find((button) => isVisible(button)) ?? buttons[0] ?? null;
  };
  const effort = () => trigger()?.getAttribute('data-selected-reasoning-effort') ?? undefined;
  const slider = () => visible(CHATGPT_EFFORT_SLIDER);
  const level = () => slider()?.querySelector('[role="slider"]')?.getAttribute('aria-valuenow') ?? undefined;
  const label = (model?: Element | null) => normalizeActivityText(model?.textContent ?? '') || undefined;
  const models = () => Array.from(document.querySelector(`${CHATGPT_EFFORT_SLIDER}, ${CHATGPT_MODEL_LIST}`)
    ?.closest('[role="menu"]')?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []);
  const currentModel = () => label(models().find((model) => model.getAttribute('aria-checked') === 'true'));
  let original: { effort: string; level?: string; model?: string } | undefined;
  let changed = false;
  let modelChanged = false;

  const open = async (signal: AbortSignal): Promise<boolean> => {
    const model = trigger();
    if (!slider() && model) await openMenu(model, slider, signal);
    const opened = await waitFor(slider, 1000, signal);
    signal.throwIfAborted();
    return !!opened;
  };
  const chooseModel = async (matches: (name: string) => boolean, signal: AbortSignal): Promise<boolean> => {
    const chosen = () => matches(currentModel() ?? '');
    // Choosing a model can close the picker, so reopen it to verify the choice.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!await open(signal)) return false;
      if (chosen()) return true;
      if (attempt === 2) return false;
      const option = () => findAll([{ kind: 'css', value: '[role="menuitemradio"]' }]).find((model) => matches(label(model) ?? '')) ?? null;
      const list = visible(CHATGPT_MODEL_LIST);
      if (!option() && list) {
        list.click();
        record({ stage: 'modePrerequisite', outcome: 'opened' });
      }
      const choice = await waitFor(option, 1000, signal);
      signal.throwIfAborted();
      if (!choice) return false;
      if (original) original.model ??= currentModel();
      changed = modelChanged = true;
      choice.click();
      record({ stage: 'modePrerequisite', outcome: 'selected' });
      await waitFor(() => (chosen() && slider()) || !models().length ? true : null, 1500, signal);
      signal.throwIfAborted();
    }
    return false;
  };
  const setEffort = async (target: string, targetLevel: number, signal: AbortSignal): Promise<boolean> => {
    for (let attempt = 0; attempt < 8 && effort() !== target; attempt += 1) {
      if (!await open(signal)) break;
      const control = slider();
      const previous = level();
      if (!control || previous === undefined || Number(previous) === targetLevel) break;
      changed = true;
      pressMenuKey(control, Number(previous) > targetLevel ? 'ArrowLeft' : 'ArrowRight');
      await waitFor(() => effort() === target || level() !== previous ? true : null, 500, signal);
      signal.throwIfAborted();
      if (level() === previous) break;
    }
    return effort() === target;
  };
  const close = (signal: AbortSignal) => closeMenu(trigger, slider, signal);

  return {
    async selectInstant(signal: AbortSignal): Promise<boolean> {
      const selected = effort();
      if (selected === undefined || selected === 'none') return false;
      original ??= { effort: selected };
      try {
        if (!await open(signal)) return false;
        original.level ??= level();
        original.model ??= currentModel();
        const defaultModel = await chooseModel((name) => /^default/i.test(name), signal);
        return effort() === 'none' || (defaultModel && await setEffort('none', 0, signal));
      } finally {
        if (!signal.aborted) await close(signal);
      }
    },
    /** Undoes what `selectInstant` changed. Returns false if the model may still differ, and can then be tried again. */
    async restore(signal: AbortSignal): Promise<boolean> {
      if (!changed || !original) return true;
      const { effort: originalEffort, level: originalLevel, model } = original;
      let restored = false;
      try {
        restored = (!modelChanged || (model !== undefined && await chooseModel((name) => name === model, signal)))
          && (effort() === originalEffort
            || (originalLevel !== undefined && await setEffort(originalEffort, Number(originalLevel), signal)));
        await close(signal);
      } catch {
        restored = false;
      }
      if (restored) changed = false;
      record({ stage: 'modePrerequisite', outcome: restored ? 'restored' : 'failed' });
      return restored;
    },
  };
}

type ChatGptModelPicker = ReturnType<typeof chatGptModelPicker>;
const MODEL_NOT_RESTORED = 'ChatGPT may still be set to Instant. Choose your usual model again.';

async function confirmResearchMode(
  adapter: ProviderAdapter, signal: AbortSignal, record: RecordLaunchStep, timeoutMs = 0,
): Promise<boolean> {
  const started = performance.now();
  const findMarker = async (ms: number) => {
    const marker = await waitFor(() => findElementMatch(adapter.selectors.modeConfirmed), ms, signal);
    signal.throwIfAborted();
    return marker;
  };
  let marker = await findMarker(adapter.confirmModeInMenu ? Math.min(300, timeoutMs) : timeoutMs);
  if (!marker && adapter.confirmModeInMenu) {
    const { choice, selected } = await findResearchControl(adapter, signal, record, 1500, true);
    const checked = /^menuitem(?:checkbox|radio)$/.test(choice?.element.getAttribute('role') ?? '')
      && choice?.element.getAttribute('aria-checked') === 'true';
    if (checked) record({ stage: 'modeOption', outcome: 'confirmed', selectorIndex: choice?.selectorIndex });
    if (await researchMenu(adapter).close(signal)) {
      if (checked) {
        record({ stage: 'modeConfirmed', outcome: 'confirmed' });
        return true;
      }
      // A plain menu item has no checked state, so its indicator is the only evidence.
      marker = selected ?? await findMarker(Math.max(0, timeoutMs - (performance.now() - started)));
    }
  }
  record({ stage: 'modeConfirmed', outcome: marker ? 'confirmed' : 'missing', selectorIndex: marker?.selectorIndex });
  return !!marker;
}

type ModeActivation = { mode: LaunchResearchMode } | { error: string };

async function activateGrokModelPicker(signal: AbortSignal, record: RecordLaunchStep): Promise<ModeActivation> {
  const adapter = ADAPTERS.grok;
  const picker = await waitFor(() => findElement(GROK_MODEL_PICKER), 1500, signal);
  signal.throwIfAborted();
  if (!picker) {
    record({ stage: 'expertModel', outcome: 'missing' });
    return { error: 'Grok did not offer DeepSearch or Expert mode.' };
  }
  const option = () => findElementMatch(adapter.selectors.modeOption) ?? findElementMatch(GROK_EXPERT_OPTION);
  const expanded = () => isExpanded(picker) ? picker : null;
  const close = () => closeMenu(() => findElement(GROK_MODEL_PICKER), () => option()?.element ?? null, signal);
  if (!expanded()) await openMenu(picker, () => expanded() ?? option()?.element ?? null, signal);
  const choice = await waitFor(option, 1500, signal);
  signal.throwIfAborted();
  const deepSearch = findElementMatch(adapter.selectors.modeOption);
  if (deepSearch && deepSearch.element === choice?.element) {
    deepSearch.element.click();
    record({ stage: 'modeOption', outcome: 'selected', selectorIndex: deepSearch.selectorIndex });
    const confirmed = await confirmResearchMode(adapter, signal, record, 3000);
    await close();
    return confirmed ? { mode: 'research' } : { error: 'Could not verify Grok DeepSearch.' };
  }

  if (choice && choice.element.getAttribute('aria-checked') !== 'true') {
    choice.element.click();
    record({ stage: 'expertModel', outcome: 'selected' });
  }
  await close();
  const selected = await waitFor(() => findElement(GROK_EXPERT_SELECTED), 1500, signal);
  signal.throwIfAborted();
  record({ stage: 'expertModel', outcome: selected ? 'confirmed' : 'missing' });
  return selected ? { mode: 'grok-expert' } : { error: 'Grok did not offer DeepSearch or a selectable Expert mode.' };
}

async function activateResearchMode(
  adapter: ProviderAdapter, signal: AbortSignal, record: RecordLaunchStep, modelPicker: ChatGptModelPicker,
): Promise<ModeActivation> {
  const { close } = researchMenu(adapter);
  const initial = findElementMatch(adapter.selectors.modeConfirmed);
  if (initial) {
    record({ stage: 'modeConfirmed', outcome: 'confirmed', selectorIndex: initial.selectorIndex });
    return { mode: 'research' };
  }
  let { entry, choice, selected } = await findResearchControl(adapter, signal, record, 3000);
  if (adapter.id === 'chatgpt' && !choice && !selected && entry) {
    await close(signal);
    const instant = await modelPicker.selectInstant(signal);
    record({ stage: 'modePrerequisite', outcome: instant ? 'confirmed' : 'missing' });
    if (instant) {
      ({ entry, choice, selected } = await findResearchControl(adapter, signal, record, 3000));
      // A closing model popup can intercept the first press on the composer tools.
      if (!choice && !selected && entry?.element.getAttribute('aria-expanded') === 'false') {
        ({ entry, choice, selected } = await findResearchControl(adapter, signal, record, 1500));
      }
    }
  }
  if (selected) {
    await close(signal);
    record({ stage: 'modeConfirmed', outcome: 'confirmed', selectorIndex: selected.selectorIndex });
    return { mode: 'research' };
  }
  if (!choice) {
    record({ stage: 'modeOption', outcome: 'missing' });
    await close(signal);
    if (adapter.id === 'grok') return activateGrokModelPicker(signal, record);
    const error = adapter.unavailableResearchMessage ?? (entry
      ? 'Could not find the deep research mode option.' : 'Could not find the deep research mode control.');
    return { error: await modelPicker.restore(signal) ? error : `${error} ${MODEL_NOT_RESTORED}` };
  }
  if (choice.element.getAttribute('aria-checked') !== 'true') {
    choice.element.click();
    record({ stage: 'modeOption', outcome: 'selected', selectorIndex: choice.selectorIndex });
  }
  const confirmed = await confirmResearchMode(adapter, signal, record, 3000);
  await close(signal);
  if (!confirmed) {
    return { error: 'Could not confirm deep research mode. Set it manually and send.' };
  }
  return { mode: 'research' };
}

type LaunchPreparation =
  | { ready: true; composer: HTMLElement; submit?: HTMLElement; existingDraft: boolean; researchMode: LaunchResearchMode }
  | { ready: false; status: 'manual_required' | 'unauthenticated' | 'quota_exhausted'; detail: string; freshRunRequired?: true; navigatedAway?: true };
type LaunchMode =
  | { dryRun: true; useExistingDraft?: boolean }
  | { dryRun: false; reportPhase: (status: 'setting_mode' | 'submitting', grokExpert?: boolean) => Promise<void> };

async function prepareLaunch(
  adapter: ProviderAdapter, query: string, signal: AbortSignal, record: RecordLaunchStep,
  mode: LaunchMode, modelPicker: ChatGptModelPicker,
): Promise<LaunchPreparation> {
  const { selectors } = adapter;
  let composerSelectors = selectors.composer;
  let composer: ReturnType<typeof findElementMatch> = null;
  for (let attempt = 0; attempt < 2 && !composer; attempt += 1) {
    if (findElement(selectors.loginWall)) {
      record({ stage: 'composer', outcome: 'login_required' });
      return { ready: false, status: 'unauthenticated', detail: `Not signed in to ${adapter.label}.` };
    }
    if (findTrustedPageQuotaNotice(adapter, candidateResponseRoots(adapter))) {
      record({ stage: 'composer', outcome: 'quota_exhausted' });
      return { ready: false, status: 'quota_exhausted', detail: `${adapter.label} deep research limit reached.` };
    }
    if (attempt && selectors.composerFallback) composerSelectors = [...selectors.composer, ...selectors.composerFallback];
    composer = await waitFor(() => findElementMatch(composerSelectors), 15_000, signal);
    signal.throwIfAborted();
    if (!composer && attempt === 0) await delay(2000);
    signal.throwIfAborted();
  }
  record({ stage: 'composer', outcome: composer ? 'found' : 'missing', selectorIndex: composer?.selectorIndex });
  const existingDraft = mode.dryRun && mode.useExistingDraft && composer ? currentText(composer.element).trim() : '';
  if (existingDraft) query = existingDraft;
  let inserted: { editor: HTMLElement; text: string } | undefined;
  // Sending into a chat that has already started would repeat the query or answer someone else's question.
  const checkPage = (): LaunchPreparation | undefined => {
    const { kind } = classifyProviderPage(location.href, adapter.id);
    if (kind === 'entry') return;
    record({ stage: 'draft', outcome: 'unavailable' });
    return { ready: false, status: 'manual_required',
      detail: mode.dryRun ? 'The provider tab moved away from the new chat.'
        : kind === 'conversation' ? CHAT_ALREADY_STARTED : `Return to the new ${adapter.label} chat to continue setup.`,
      ...(mode.dryRun ? {} : kind === 'conversation' ? { freshRunRequired: true } : { navigatedAway: true }) };
  };
  if (!composer) return checkPage() ?? { ready: false, status: 'manual_required', detail: 'Page did not become ready after two attempts.' };
  const checkComposer = (element: HTMLElement): LaunchPreparation | undefined => {
    const pageBlock = checkPage();
    if (pageBlock || !mode.dryRun) return pageBlock;
    // ChatGPT can replace its editor while the page loads, which loses the sample.
    if (inserted && inserted.editor !== element && !currentText(element).trim()) inserted = undefined;
    if ((existingDraft || inserted) && !draftMatches(element, inserted?.text ?? query)) {
      record({ stage: 'draft', outcome: 'changed' });
      return { ready: false, status: 'manual_required', detail: 'The existing draft changed during setup.' };
    }
    if (!existingDraft && !inserted && hasOtherDraft(element, query, adapter.id === 'chatgpt')) {
      record({ stage: 'draft', outcome: 'draft_present' });
      return { ready: false, status: 'manual_required', detail: 'The test tab already contains a draft. Open the test tab to review it.' };
    }
  };
  const initialBlock = checkComposer(composer.element);
  if (initialBlock) return initialBlock;

  const fillDraft = async () => {
    signal.throwIfAborted();
    if (!composer) {
      record({ stage: 'draft', outcome: 'unavailable' });
      return false;
    }
    if (existingDraft) {
      const matched = draftMatches(composer.element, query);
      record({ stage: 'draft', insertion: 'existing', outcome: matched ? 'matched' : 'changed' });
      return matched;
    }
    const editor = composer.element;
    const filled = await injectQuery(editor, query, (insertion, outcome) => record({ stage: 'draft', outcome, insertion }),
      { strategy: adapter.draftInsertion, splitLines: import.meta.env.FIREFOX, signal });
    if (mode.dryRun && editor.isConnected) inserted = { editor, text: currentText(editor) };
    return filled;
  };
  // ChatGPT inserts its research token into the editor at the draft's caret. A draft that fails here is retried below.
  if (adapter.id === 'chatgpt') await fillDraft();
  signal.throwIfAborted();
  const afterDraft = checkPage();
  if (afterDraft) return afterDraft;
  if (!mode.dryRun) await mode.reportPhase('setting_mode');
  signal.throwIfAborted();
  const activation = await activateResearchMode(adapter, signal, record, modelPicker);
  const afterMode = checkPage();
  if (afterMode) return afterMode;
  const grokExpert = 'mode' in activation && activation.mode === 'grok-expert';
  if ('mode' in activation && !mode.dryRun) await mode.reportPhase('submitting', grokExpert);
  signal.throwIfAborted();
  composer = findElementMatch(composerSelectors);
  const draftBlock = composer && checkComposer(composer.element);
  if (draftBlock) return draftBlock;
  if (grokExpert) {
    const expertQuery = grokExpertQuery(query);
    if (existingDraft && expertQuery !== query) {
      record({ stage: 'draft', outcome: 'draft_present' });
      return { ready: false, status: 'manual_required', detail: 'Expert mode verified. Run the sample check to verify the cited-search instruction. The existing draft was preserved.' };
    }
    query = expertQuery;
  }
  const filled = await fillDraft();
  signal.throwIfAborted();
  const afterFill = checkPage();
  if (afterFill) return afterFill;
  if ('error' in activation) {
    const detail = mode.dryRun
      ? `${activation.error} ${filled ? `${existingDraft ? 'Existing' : 'Sample'} draft verified.` : 'Could not verify the draft.'}`
      : filled ? activation.error : `${activation.error} Check the draft and paste the query if needed.`;
    return { ready: false, status: 'manual_required', detail };
  }
  if (!composer || !filled) {
    return { ready: false, status: 'manual_required', detail: `Could not verify the draft. ${grokExpert ? 'Expert mode' : 'Deep research'} is on.${
      mode.dryRun ? '' : ' Replace the draft with your query before sending.'}` };
  }
  composer.element.focus();
  if (adapter.submitStrategy === 'button') await waitFor(() => findElementMatch(selectors.submitButton), 12000, signal);
  signal.throwIfAborted();
  const afterSendControl = checkPage();
  if (afterSendControl) return afterSendControl;
  const researchModeReady = grokExpert ? !!findElement(GROK_EXPERT_SELECTED) : await confirmResearchMode(adapter, signal, record);
  const pageBlock = checkPage();
  if (pageBlock) return pageBlock;
  if (grokExpert) record({ stage: 'expertModel', outcome: researchModeReady ? 'confirmed' : 'cleared' });
  if (!researchModeReady) {
    if (!grokExpert) record({ stage: 'modeConfirmed', outcome: 'cleared' });
    return { ready: false, status: 'manual_required', detail: `${grokExpert ? 'Grok Expert' : 'Deep research'} mode changed during setup. Select it before sending.` };
  }
  composer = findElementMatch(composerSelectors);
  if (!composer || !draftMatches(composer.element, query)) {
    record({ stage: 'draft', outcome: composer ? 'changed' : 'unavailable' });
    return { ready: false, status: 'manual_required', detail: 'The draft changed during the research mode check.' };
  }
  if (adapter.submitStrategy === 'enter') return { ready: true, composer: composer.element, existingDraft: !!existingDraft, researchMode: activation.mode };
  const verifiedSubmit = findElementMatch(selectors.submitButton);
  record({ stage: 'submitButton', outcome: verifiedSubmit ? 'found' : 'missing', selectorIndex: verifiedSubmit?.selectorIndex });
  if (!verifiedSubmit) {
    return { ready: false, status: 'manual_required', detail: mode.dryRun
      ? 'The Send control was unavailable.' : 'The send control was unavailable. Send the pre-filled query manually.' };
  }
  return { ready: true, composer: composer.element, submit: verifiedSubmit.element, existingDraft: !!existingDraft, researchMode: activation.mode };
}

async function checkLaunch(adapter: ProviderAdapter, invalidated: AbortSignal, useExistingDraft?: boolean): Promise<LaunchCheckResult & { steps: LaunchStep[] }> {
  const { steps, record } = collectLaunchSteps();
  const signal = AbortSignal.any([invalidated, AbortSignal.timeout(LAUNCH_CHECK_TIMEOUT_MS)]);
  const modelPicker = chatGptModelPicker(record);
  const check = async (): Promise<LaunchCheckResult> => {
    if (active || classifyProviderPage(location.href, adapter.id).kind !== 'entry') {
      record({ stage: 'result', outcome: 'blocked' });
      return { ready: false, detail: 'The check needs a new provider chat.' };
    }
    const result = await prepareLaunch(adapter, LAUNCH_CHECK_QUERY, signal, record, { dryRun: true, useExistingDraft }, modelPicker);
    record({ stage: 'result', outcome: result.ready ? 'dry_run_ready' : 'blocked' });
    return { ready: result.ready, detail: result.ready
      ? `${result.researchMode === 'grok-expert' ? 'Expert mode and the cited-search draft' : `Research mode and the ${result.existingDraft ? 'existing' : 'sample'} draft`} verified. Stopped before Send.` : result.detail };
  };
  const result = await check().catch((): LaunchCheckResult => {
    record({ stage: 'result', outcome: signal.aborted ? 'timed_out' : 'failed' });
    return { ready: false, detail: signal.aborted ? 'The provider did not finish setup in time.' : 'The provider check could not finish setup.' };
  });
  // A check must not leave the account on a different model.
  const restored = await modelPicker.restore(AbortSignal.any([invalidated, AbortSignal.timeout(MODEL_RESTORE_TIMEOUT_MS)]));
  // Setup may have reported an earlier failed attempt.
  const detail = result.detail.replace(` ${MODEL_NOT_RESTORED}`, '');
  return { ...result, detail: restored ? detail : `${detail} ${MODEL_NOT_RESTORED}`, steps };
}

async function stopBeforeSend(
  run: ActiveRun, modelPicker: ChatGptModelPicker, detail: string, reason?: ContentStateReason, status: ProviderRunStatus = 'manual_required',
): Promise<void> {
  if (run.stopped) return;
  if (status === 'manual_required') {
    run.manualSetup = reason === 'provider_navigation' ? 'detached' : reason ? 'required' : 'retryable';
  }
  const restored = await modelPicker.restore(AbortSignal.any([run.abort.signal, AbortSignal.timeout(MODEL_RESTORE_TIMEOUT_MS)]));
  if (active !== run || run.stopped) return;
  const message = detail.replace(` ${MODEL_NOT_RESTORED}`, '');
  reportEventually(status, restored ? message : `${message} ${MODEL_NOT_RESTORED}`, undefined, reason);
}

async function automate(
  run: ActiveRun, record: RecordLaunchStep, signal: AbortSignal, modelPicker: ChatGptModelPicker, launchDeadline?: number,
): Promise<boolean> {
  const { adapter } = run;
  const timedOut = () => signal.aborted || (launchDeadline !== undefined && Date.now() >= launchDeadline);
  const assertLaunch = () => {
    signal.throwIfAborted();
    if (timedOut()) throw new Error('Provider setup timed out.');
  };
  assertLaunch();
  // Setup chooses Grok's mode again, so an earlier pass's Expert query no longer describes the draft.
  run.submittedQuery = run.baseQuery;
  if (run.status === 'pending') await report('opening', undefined, undefined, undefined, { signal });
  if (run.status !== 'setting_mode') await report('awaiting_ready', undefined, undefined, undefined, { signal });
  assertLaunch();
  const preparation = await prepareLaunch(adapter, run.baseQuery, signal, record, {
    dryRun: false,
    async reportPhase(status, grokExpert) {
      assertLaunch();
      if (status === 'submitting') run.submittedQuery = grokExpert ? grokExpertQuery(run.baseQuery) : run.baseQuery;
      if (run.status !== status) await report(status, undefined, undefined, undefined, { grokExpert, signal });
    },
  }, modelPicker);
  assertCurrent(run);
  assertLaunch();
  if (!preparation.ready) {
    record({ stage: 'result', outcome: 'blocked' });
    // After a detour, the coordinator resumes setup when the tab is back on the new chat.
    const reason = preparation.freshRunRequired ? 'fresh_run_required' : preparation.navigatedAway ? 'provider_navigation' : undefined;
    await stopBeforeSend(run, modelPicker, preparation.detail, reason, preparation.status);
    return false;
  }
  const { composer, submit, researchMode } = preparation;
  const page = classifyProviderPage(location.href, adapter.id);
  if (page.kind !== 'entry') {
    record({ stage: 'result', outcome: 'blocked' });
    await (page.kind === 'conversation'
      ? stopBeforeSend(run, modelPicker, CHAT_ALREADY_STARTED, 'fresh_run_required')
      : stopBeforeSend(run, modelPicker, `Return to the new ${adapter.label} chat to continue setup.`, 'provider_navigation'));
    return false;
  }
  // Record the Send before clicking. A detour that outran this report would resume setup and send the query twice.
  const recorded = await report('submitting', undefined, undefined, 'submission_attempted', { signal }).then(() => true, () => false);
  if (active !== run || run.stopped) return false;
  const blockSend = async (detail: string) => {
    const expired = timedOut();
    record({ stage: 'result', outcome: expired ? 'timed_out' : 'blocked' });
    await stopBeforeSend(run, modelPicker, expired ? SETUP_TIMED_OUT : detail, 'automatic_send_blocked');
    return false;
  };
  if (!recorded || run.status !== 'submitting' || run.submission !== 'attempted') {
    return blockSend(SEND_NOT_RECORDED);
  }
  const { selectors } = adapter;
  const currentControls = () => classifyProviderPage(location.href, adapter.id).kind === 'entry'
    && run.status === 'submitting' && run.submission === 'attempted'
    && findElement([...selectors.composer, ...selectors.composerFallback ?? []]) === composer
    && !composer.closest('[inert]')
    && draftMatches(composer, run.submittedQuery)
    && (!submit || (findElement(selectors.submitButton) === submit && !submit.closest('[inert]') && !submit.matches(':disabled')));
  const pageChanged = 'The page changed before Send. Check the draft and send it from the provider tab.';
  if (timedOut() || !currentControls()) return blockSend(pageChanged);
  const modeReady = researchMode === 'grok-expert' ? !!findElement(GROK_EXPERT_SELECTED)
    : !!findElement(selectors.modeConfirmed) || (adapter.confirmModeInMenu && await confirmResearchMode(adapter, signal, record));
  assertCurrent(run);
  if (timedOut() || !currentControls()) return blockSend(pageChanged);
  if (!modeReady) return blockSend(`${researchMode === 'grok-expert' ? 'Grok Expert' : 'Deep research'} mode changed before Send. Select it before sending.`);
  markSubmissionAttempted(run);
  record({ stage: 'result', outcome: 'ready_to_send' });
  if (submit) submit.click();
  else submitWithEnter(composer);
  return true;
}

function markSubmissionAttempted(run: ActiveRun): void {
  run.cardBaseline = run.adapter.id === 'chatgpt' ? latestChatGptCard() : null;
  run.userMessageBaseline = new Set(visibleUserMessages());
  run.submissionAttempted = true;
}

function visibleUserMessages(): HTMLElement[] {
  return normalizeResponseRoots([...document.querySelectorAll<HTMLElement>(USER_MESSAGE)].filter((message) =>
    !message.closest('nav, aside, [role="navigation"], [contenteditable="true"]') && !isEffectivelyHidden(message)));
}

function precedes(left: Node, right: Node): boolean {
  return Boolean(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/** Editors and message bubbles format the same query differently, so compare only its letters and digits. */
function comparableText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function showsQuery(body: HTMLElement, query: string): boolean {
  const shown = visibleMessageText(body, USER_MESSAGE_LABELS);
  const text = comparableText(shown);
  const wanted = comparableText(query);
  if (!wanted) return normalizeVisibleText(shown.normalize('NFC')) === normalizeVisibleText(query.normalize('NFC'));
  if (text === wanted) return true;
  // Ordered-list markers are rendered by the browser, outside the list item's text.
  return !!text && !!body.querySelector('ol > li') && text === comparableText(query.replace(/^[ \t]*\d+[.)][ \t]+/gm, ''));
}

/** Verify the specific user turn before adopting provider activity or a response. */
function submissionEvidence(run: ActiveRun): HTMLElement | null {
  const { adapter } = run;
  if (classifyProviderPage(location.href, adapter.id).kind === 'unsupported') return null;
  const query = run.submittedQuery;
  if (!normalizeVisibleText(query)) return null;
  const editor = findElement([...adapter.selectors.composer, ...adapter.selectors.composerFallback ?? []]);
  if (editor && draftMatches(editor, query)) return null;

  const card = adapter.id === 'chatgpt' ? latestChatGptCard() : null;
  const latestResponse = candidateResponseRoots(adapter).at(-1) ?? null;
  const latestCard = card && card !== run.cardBaseline && (!latestResponse || precedes(latestResponse, card)) ? card : null;
  const plan = adapter.selectors.planApproval && findAll(adapter.selectors.planApproval).at(-1);
  const stop = isInteractiveProgressIndicator(findStreamingIndicator(adapter, latestResponse));
  const reply = latestCard ?? latestResponse ?? plan;
  const messages = visibleUserMessages();
  const turn = reply ? messages.findLast((message) => !message.contains(reply) && precedes(message, reply)) : messages.at(-1);
  if (!turn || run.userMessageBaseline.has(turn)) return null;
  const body = adapter.id === 'gemini' ? turn.querySelector<HTMLElement>('.query-text') ?? turn : turn;
  if (!showsQuery(body, query)) return null;
  if (latestCard || isNewFinalResponse(latestResponse, run.finalResponseBaseline)) return turn;
  // Global controls can belong to a newer, unanswered turn.
  return turn === messages.at(-1) && (stop || plan) ? turn : null;
}

/** Confirms a Send whose proof appeared late, or whose confirmation the coordinator could not accept yet. */
function confirmLateSubmission(run: ActiveRun): boolean {
  if (!run.submissionAttempted) return false;
  if (!submissionEvidence(run)) return false;
  if (run.submission === 'pending') reportEventually(run.manualSetup ? 'manual_required' : run.status, undefined, undefined, 'submission_attempted');
  reportEventually('researching', undefined, Date.now(), 'submission_confirmed');
  return true;
}

async function confirmSubmission(run: ActiveRun, record?: RecordLaunchStep): Promise<void> {
  if (run.submission === 'pending') {
    reportEventually(run.manualSetup ? 'manual_required' : run.status, undefined, undefined, 'submission_attempted');
  }
  const submitted = await waitFor(() => submissionEvidence(run), SUBMISSION_TIMEOUT_MS, run.abort.signal);
  assertCurrent(run);
  beginMonitoring();
  if (!submitted) {
    record?.({ stage: 'result', outcome: 'unconfirmed' });
    // Monitoring still confirms the query if its proof appears later.
    reportEventually('manual_required', UNVERIFIED_SEND);
    return;
  }
  record?.({ stage: 'result', outcome: 'submitted' });
  await report('researching', undefined, Date.now(), 'submission_confirmed');
}

function normalizeResponseRoots(roots: readonly HTMLElement[]): HTMLElement[] {
  const unique = Array.from(new Set(roots));
  const outermost = unique.filter((candidate) => !unique.some((other) => other !== candidate && other.contains(candidate)));
  return outermost.sort((left, right) => {
    if (left === right) return 0;
    return left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });
}

function candidateResponseRoots(adapter: ProviderAdapter): HTMLElement[] {
  return normalizeResponseRoots(
    adapter.selectors.finalMessageRoot.flatMap((selector) => findAll([selector], document, RESPONSE_VISIBILITY)),
  );
}

function completedResponseRoots(adapter: ProviderAdapter): HTMLElement[] {
  const candidates = candidateResponseRoots(adapter);
  return completedResponseRootsForCandidates(adapter, candidates);
}

function completedResponseRootsForCandidates(
  adapter: ProviderAdapter,
  candidates: readonly HTMLElement[],
): HTMLElement[] {
  const completed = findAll(adapter.selectors.finalMessageRoot, document, RESPONSE_VISIBILITY);
  return normalizeResponseRoots(completed.map((root) => (
    candidates.find((candidate) => candidate === root || candidate.contains(root)) ?? root
  )));
}

function responseActivityTextWithoutCitations(snapshot: ResponseSnapshot): string {
  return snapshot.activityTextWithoutCitations;
}

function planResponseStillGuarded(
  root: HTMLElement,
  snapshot: ResponseSnapshot,
  guard: PlanResponseGuard | undefined,
): boolean {
  if (!guard || guard.root !== root) return false;
  const currentText = responseActivityTextWithoutCitations(snapshot);
  if (currentText === guard.activityText) return true;
  const planIndex = currentText.indexOf(guard.activityText);
  const planRemains = planIndex >= 0 || tokenContainment(currentText, guard.activityText) >= 0.8;
  if (!planRemains) return false;
  const appendedLength = planIndex >= 0
    ? normalizeActivityText(
      `${currentText.slice(0, planIndex)} ${currentText.slice(planIndex + guard.activityText.length)}`,
    ).length
    : Math.max(0, currentText.length - guard.activityText.length);
  return appendedLength < PLAN_APPENDED_REPORT_MIN_CHARS;
}

function responseStillGuardedByPlan(
  root: HTMLElement,
  snapshot: ResponseSnapshot,
  guards: readonly PlanResponseGuard[],
): boolean {
  return guards.some((guard) => planResponseStillGuarded(root, snapshot, guard));
}

function findTrustedPageQuotaNotice(
  adapter: ProviderAdapter,
  responseRoots: readonly HTMLElement[],
): HTMLElement | null {
  return findAll(adapter.selectors.quotaNotice, document).find((element) => (
    !responseRoots.some((root) => root.contains(element))
    && !element.closest(PAGE_QUOTA_EXCLUDED_REGION)
    && normalizeActivityText(element.textContent ?? '').length <= 500
    && PAGE_QUOTA_TERMINAL.test(normalizeActivityText(element.textContent ?? ''))
    && Boolean(element.closest(PAGE_QUOTA_REGION))
  )) ?? null;
}

async function currentResponseSnapshot(
  adapter: ProviderAdapter,
  expectedRunId?: RunId,
  expectedConversationKey?: string,
): Promise<CurrentResponseSnapshot> {
  const pageIdentity = classifyProviderPage(location.href, adapter.id);
  if (pageIdentity.kind === 'unsupported') {
    throw new Error(`The current ${adapter.label} page is not a conversation or entry page.`);
  }
  const currentConversationKey = pageIdentity.kind === 'conversation' ? pageIdentity.key : undefined;
  if (expectedRunId !== undefined) {
    if (active && active.id !== expectedRunId) throw new Error('The provider tab is attached to a different run.');
    if (expectedConversationKey && (!conversationKeysMatch(expectedConversationKey, currentConversationKey, adapter.id)
      || (active?.conversationKey && !conversationKeysMatch(expectedConversationKey, active.conversationKey, adapter.id)))) {
      throw new Error('The provider tab is showing a different or unverified conversation.');
    }
    if (!expectedConversationKey && (pageIdentity.kind !== 'entry' || active?.conversationKey !== undefined)) {
      throw new Error('The provider tab could not verify the expected entry-page run.');
    }
  }
  const identity = { provider: adapter.id, activeRunId: active?.id, conversationKey: currentConversationKey };
  const root = candidateResponseRoots(adapter).at(-1);
  if (adapter.id === 'chatgpt') {
    const card = latestChatGptCard();
    // A message after the research card is a newer response than its report.
    const answered = card && root && normalizeActivityText(root.textContent ?? '')
      && card.compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING;
    if (card && !answered) {
      return { ...identity, pageUrl: location.href, domMarkdown: '', domCitations: [], reportFrame: { token: await identifyChatGptCard(card) } };
    }
  }
  if (!root) throw new Error(`No ${adapter.label} response is available to copy.`);
  const signal = AbortSignal.timeout(EXPORT_TIMEOUT_MS);
  const { snapshot: reportSnapshot, citations, sourceWarnings } = await readReport(adapter, root, signal);
  let additionalSources: DomCitation[] = [];
  const grokSourcesToggle = adapter.id === 'grok' ? grokSourcesControl(root) : null;
  if (grokSourcesToggle) {
    const listed = await captureGrokResponseSources(grokSourcesToggle, signal);
    const trail = listed ? undefined : await captureGrokResearchTrail(document, grokSourcesToggle, 5000, signal);
    additionalSources = listed?.sources ?? trailCitations(trail!);
    sourceWarnings.push(...(listed ?? trail!).warnings);
  }
  if (currentConversationKey && !conversationKeysMatch(currentConversationKey, normalizeConversationKey(location.href, adapter.id), adapter.id)) {
    throw new Error('The provider tab moved to a different conversation while opening its report.');
  }
  const domMarkdown = contentToMarkdown(reportSnapshot.content);
  if (!reportSnapshot.text || !domMarkdown) throw new Error(`The current ${adapter.label} response is empty.`);
  return {
    ...identity,
    pageUrl: location.href,
    domMarkdown,
    domCitations: mergeCitationInventories(additionalSources, citations),
    ...(sourceWarnings.length ? { sourceWarnings } : {}),
  };
}

function observeConversation(run: ActiveRun): ProviderPageIdentity {
  const identity = classifyProviderPage(location.href, run.adapter.id);
  if (hasVerifiedSubmission(run) && !run.conversationKey && identity.kind === 'conversation') run.conversationKey = identity.key;
  return identity;
}

function obscuringAncestors(element: HTMLElement): Set<HTMLElement> {
  const ancestors = new Set<HTMLElement>();
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    const opacity = Number.parseFloat(getComputedStyle(current).opacity);
    if (current.getAttribute('aria-hidden')?.toLowerCase() === 'true'
      || current.hasAttribute('inert')
      || (!Number.isNaN(opacity) && opacity <= 0)) ancestors.add(current);
  }
  return ancestors;
}

function isModalBlockedControl(control: HTMLElement, root: HTMLElement): boolean {
  const rootObscurers = obscuringAncestors(root);
  return rootObscurers.size > 0
    && Array.from(obscuringAncestors(control)).some((ancestor) => rootObscurers.has(ancestor));
}

function latestChatGptCard(): HTMLIFrameElement | null {
  return findAll([{ kind: 'css', value: 'iframe[title="Deep research" i]' }])
    .filter((frame): frame is HTMLIFrameElement => frame.tagName === 'IFRAME' && isChatGptPlanUrl((frame as HTMLIFrameElement).src))
    .at(-1) ?? null;
}

function isClaudeReportComplete(root?: HTMLElement | null): boolean {
  return !!root?.matches('[data-testid="assistant-message"][data-is-streaming="false"]')
    && Boolean(findElementMatch([{ kind: 'css', value: 'button[data-cds="CardLink"][aria-label*="Research complete," i]' }], root));
}

async function claudeArtifactReport(root: HTMLElement, signal: AbortSignal): Promise<HTMLElement> {
  if (!isClaudeReportComplete(root)) return root;
  const cards = root.querySelectorAll<HTMLElement>('[data-testid="artifact-card-open"][aria-label^="View "]');
  if (cards.length !== 1) return root;
  const card = cards[0]!;
  const title = card.getAttribute('aria-label')!.slice('View '.length).trim();
  const body = () => {
    const pane = Array.from(document.querySelectorAll<HTMLElement>('[role="region"][aria-label^="Artifact panel: "]'))
      .find((element) => element.getAttribute('aria-label') === `Artifact panel: ${title}` && !isEffectivelyHidden(element));
    const markdown = [...(pane?.querySelectorAll<HTMLElement>('[role="group"][aria-label] .standard-markdown') ?? [])]
      .find((element) => element.closest('[role="group"]')?.getAttribute('aria-label') === title);
    return markdown?.querySelector('h1, h2, h3, p, li') ? markdown : null;
  };
  signal.throwIfAborted();
  if (!body()) card.click();
  if (!await waitFor(body, 5000, signal)) {
    signal.throwIfAborted();
    throw new Error('Claude’s completed artifact did not open.');
  }
  // The panel can show its first paragraphs while the rest still loads.
  const loaded = await waitForSettled(body, (report) => report.textContent, 1000, 5000, signal);
  if (!loaded) throw new Error('Claude’s completed artifact closed before it could be read.');
  return loaded;
}

/** Claude and Gemini keep the full report in a panel beside the conversation. */
interface ReportRead {
  snapshot: ResponseSnapshot;
  citations: DomCitation[];
  sourceWarnings: string[];
}

async function readReport(adapter: ProviderAdapter, root: HTMLElement, signal: AbortSignal): Promise<ReportRead> {
  const card = adapter.id === 'gemini' ? geminiCompletedCard(root) : null;
  if (card) return readGeminiReport(root, card, signal);
  const report = adapter.id === 'claude' ? await claudeArtifactReport(root, signal) : root;
  const snapshot = createResponseSnapshot(report);
  return { snapshot, citations: domCitationInventory(report, adapter, snapshot), sourceWarnings: [] };
}

function isGrokReportComplete(root?: HTMLElement | null): boolean {
  if (!root?.matches('[data-testid="assistant-message"]') || !root.parentElement?.matches('[id^="response-"]')
    || !root.closest('[data-testid="chat-transcript-scroller"][aria-busy="false"]')) return false;
  const footer = root.nextElementSibling;
  return Boolean(footer?.matches('[data-testid="response-footer-actions"]')
    && footer.querySelector('[role="toolbar"][aria-label="Response actions" i] button[aria-label="Copy response" i]:not(:disabled):not([aria-disabled="true" i])'));
}

function grokSourcesControl(root: HTMLElement): HTMLElement | null {
  return root.matches('[data-testid="assistant-message"]') && root.parentElement?.matches('[id^="response-"]')
    && root.nextElementSibling?.matches('[data-testid="response-footer-actions"]')
    ? root.nextElementSibling.querySelector<HTMLElement>('[data-testid="conversation-response-sources"]') : null;
}

const GEMINI_COMPLETED_CARD = 'immersive-entry-chip gem-processing-card.completed';
const GEMINI_REPORT_BODY = '#extended-response-markdown-content';
// Each ambiguous title can also carry an ID that both cards used for this panel.
const ambiguousGeminiPanels = new WeakMap<HTMLElement, Map<string, string | undefined>>();

/** Another report on the page has the same title, and a panel shows only its title. */
class GeminiReportAmbiguousError extends Error {
  constructor() { super('Gemini’s full report could not be verified because another report in this chat has the same title.'); }
}

function geminiCompletedCard(root?: HTMLElement | null): HTMLElement | null {
  return Array.from(root?.querySelectorAll<HTMLElement>(GEMINI_COMPLETED_CARD) ?? []).at(-1) ?? null;
}

function geminiCardTitle(card: HTMLElement): string {
  return normalizeActivityText(card.querySelector('.card-title')?.textContent ?? '');
}

/** Names a report across re-renders, so its failed attempts are counted together. */
function geminiReportTarget(root: HTMLElement, card: HTMLElement): string {
  return JSON.stringify([root.getAttribute('data-message-id') || root.id, geminiCardTitle(card)]);
}

function geminiSameTitleCards(card: HTMLElement): HTMLElement[] {
  const title = geminiCardTitle(card);
  return [...document.querySelectorAll<HTMLElement>(GEMINI_COMPLETED_CARD)].filter((other) => other !== card && geminiCardTitle(other) === title);
}

function geminiPanelIds(card: HTMLElement): string[] {
  const chip = card.closest('immersive-entry-chip');
  return [chip, card, ...card.querySelectorAll('button[aria-controls]')]
    .flatMap((control) => control?.getAttribute('aria-controls')?.trim().split(/\s+/).filter(Boolean) ?? []);
}

function geminiPanelHasTitle(panel: HTMLElement, title: string): boolean {
  return [...panel.querySelectorAll('h2, [role="heading"][aria-level="2"]')]
    .some((heading) => !heading.closest(GEMINI_REPORT_BODY) && normalizeActivityText(heading.textContent ?? '') === title);
}

/** An explicit link identifies a panel even while its heading and report are loading. */
function geminiReportPanel(card: HTMLElement, title: string): { panel: HTMLElement | null; ambiguous: boolean } {
  const peers = geminiSameTitleCards(card);
  const peerPanelIds = new Set(peers.flatMap(geminiPanelIds));
  const panelIds = geminiPanelIds(card);
  const panels = [...document.querySelectorAll<HTMLElement>('deep-research-immersive-panel')]
    .filter((panel) => !isEffectivelyHidden(panel));
  const titled = panels.filter((panel) => geminiPanelHasTitle(panel, title));
  if (peers.length) {
    for (const panel of panels) {
      if (!titled.includes(panel) && !peerPanelIds.has(panel.id)) continue;
      const titles = ambiguousGeminiPanels.get(panel) ?? new Map<string, string | undefined>();
      const sharedId = panelIds.includes(panel.id) && peerPanelIds.has(panel.id) ? panel.id : titles.get(title);
      titles.set(title, sharedId);
      ambiguousGeminiPanels.set(panel, titles);
    }
  }
  // A same-title panel can stay open after its own card is removed from the conversation.
  const wasAmbiguous = (panel: HTMLElement) => ambiguousGeminiPanels.get(panel)?.has(title);
  const linked = panels.filter((panel) => panelIds.includes(panel.id) && !peerPanelIds.has(panel.id)
    && ambiguousGeminiPanels.get(panel)?.get(title) !== panel.id && document.getElementById(panel.id) === panel);
  const byTitle = titled.filter((panel) => !wasAmbiguous(panel));
  // A card's link can name a menu, or a panel that now shows another report. A unique title still identifies the
  // panel, and a linked panel counts only while it loads or once it shows this title.
  const showsAnotherReport = (panel: HTMLElement) => !geminiPanelHasTitle(panel, title)
    && !!panel.querySelector(`${GEMINI_REPORT_BODY}[aria-busy="false"]`);
  const candidates = peers.length ? linked
    : byTitle.length ? byTitle
      : linked.filter((panel) => !showsAnotherReport(panel));
  return { panel: candidates.length === 1 ? candidates[0]! : null, ambiguous: peers.length > 0 || titled.some(wasAmbiguous) };
}

function geminiReportBody(panel: HTMLElement | null | undefined, title: string): HTMLElement | null {
  if (!panel || !geminiPanelHasTitle(panel, title)) return null;
  const body = panel.querySelector<HTMLElement>(`${GEMINI_REPORT_BODY}[aria-busy="false"]`);
  return body?.querySelector('h1, h2, p') ? body : null;
}

/** Manual export and automatic capture both drive the same panel. */
function readGeminiReport(root: HTMLElement, card: HTMLElement, signal: AbortSignal): Promise<ReportRead> {
  const read = geminiReportReadTail.then(async () => {
    signal.throwIfAborted();
    const title = geminiCardTitle(card);
    if (!title) throw new Error('Gemini’s completed research card has no title.');
    const cardIsCurrent = () => card.isConnected && geminiCompletedCard(root) === card && geminiCardTitle(card) === title;
    const currentPanel = () => cardIsCurrent() ? geminiReportPanel(card, title) : undefined;
    const currentBody = () => geminiReportBody(currentPanel()?.panel, title);
    const failure = (message: string) => currentPanel()?.ambiguous ? new GeminiReportAmbiguousError() : new Error(message);
    let opened = currentBody();
    if (!opened && cardIsCurrent()) {
      // A click on a card whose panel is open can close it, so a panel that is still loading is left alone.
      // Only this card is clicked. It may name its panel only once the panel is open.
      if (!currentPanel()?.panel) card.click();
      opened = await waitFor(currentBody, 5000, signal);
    }
    signal.throwIfAborted();
    if (!opened) throw failure('Gemini’s completed research report did not open.');
    const report = opened;
    const assertPanel = () => {
      if (currentBody() !== report) throw failure('Gemini’s research report changed while it was being read.');
    };
    const sourceWarnings: string[] = [];
    const sources = await geminiReportSources(report, signal, sourceWarnings, assertPanel);
    assertPanel();
    const snapshot = createResponseSnapshot(report);
    return { snapshot, citations: mergeCitationInventories(sources, domCitationInventory(report, ADAPTERS.gemini, snapshot)), sourceWarnings };
  });
  geminiReportReadTail = read.then(() => undefined, () => undefined);
  return read;
}

async function geminiReportSources(
  report: HTMLElement, signal: AbortSignal, warnings: string[], assertPanel: () => void,
): Promise<DomCitation[]> {
  const lists = () => report.closest('deep-research-immersive-panel')?.querySelector('deep-research-source-lists');
  let toggle: HTMLElement | null = null;
  const read = () => {
    assertPanel();
    const used = lists()?.querySelector<HTMLElement>('.used-sources');
    const sources = used ? sourceLinkInventory(used) : [];
    if (sources.length) return sources;
    if (!toggle) {
      toggle = lists()?.querySelector<HTMLElement>('[data-test-id="used-sources-button"] button[aria-expanded="false"]') ?? null;
      toggle?.click();
    }
    return null;
  };
  try {
    const sources = await waitForSettled(read, (found) => found.length, 300, 4000, signal);
    if (!sources) warnings.push('Gemini’s source list did not load, so this report can be missing sources.');
    return sources ?? [];
  } finally {
    const opened = toggle as HTMLElement | null;
    if (opened?.isConnected && opened.getAttribute('aria-expanded') === 'true') opened.click();
  }
}

function findStreamingIndicator(adapter: ProviderAdapter, root?: HTMLElement | null): HTMLElement | null {
  if (adapter.id === 'claude' && isClaudeReportComplete(root)) return null;
  if (adapter.id === 'gemini' && geminiCompletedCard(root)) return null;
  if (adapter.id === 'grok') {
    const busy = findElement([{ kind: 'css', value: '[data-testid="chat-transcript-scroller"][aria-busy="true"]' }]);
    if (busy || isGrokReportComplete(root)) return findElement(GROK_STOP_CONTROL) ?? busy;
  }
  const visible = findElement(adapter.selectors.streamingIndicator);
  if (visible || !root) return visible;
  const rootObscurers = obscuringAncestors(root);
  if (!rootObscurers.size) return null;
  return findAll(adapter.selectors.streamingIndicator, document, RESPONSE_VISIBILITY)
    .find((candidate) => Array.from(obscuringAncestors(candidate)).some((ancestor) => rootObscurers.has(ancestor))) ?? null;
}

function isInteractiveProgressIndicator(element: HTMLElement | null): boolean {
  return Boolean(element && (element instanceof HTMLButtonElement
    || element.getAttribute('role') === 'button'
    || (element instanceof HTMLInputElement && ['button', 'submit'].includes(element.type))));
}

function progressActivitySignature(element: HTMLElement | null): string | undefined {
  if (!element) return undefined;
  return [element.getAttribute('aria-label'), element.getAttribute('title'), element.getAttribute('data-state'),
    element.textContent]
    .map((value) => normalizeActivityText(value ?? '').replace(PROGRESS_TRAILING_DURATION, '').trim())
    .join('\u0000');
}

function activitySignature(
  root: HTMLElement | null,
  snapshot: ResponseSnapshot | undefined,
  progress: HTMLElement | null,
): ActivitySignature {
  const responseText = root && snapshot ? responseActivityTextWithoutCitations(snapshot) : undefined;
  return {
    response: root && responseText !== undefined ? responseFingerprint(root, responseText) : undefined,
    progress: progressActivitySignature(progress),
  };
}

function observePlanActivation(run: ActiveRun, episode: PlanApprovalEpisode, element: HTMLElement): void {
  if (episode.element === element) return;
  episode.element = element;
  const markIntent = (event: Event) => {
    if (event.isTrusted && active === run && run.planApproval.current === episode) episode.approvalIntent = true;
  };
  element.addEventListener('click', markIntent, { capture: true });
  element.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') markIntent(event);
  }, { capture: true });
}

function timedOutActivityResumed(run: ActiveRun, signature: ActivitySignature, now = Date.now()): boolean {
  if (run.researchTimedOutAt === undefined) return false;
  if (run.timeoutActivity.phase === 'hydrating') {
    if (signature.response !== undefined || signature.progress !== undefined) {
      run.timeoutActivity = {
        phase: 'baseline', signature, responseArmed: false, responseStableSince: now,
      };
    }
    return false;
  }
  const checkpoint = run.timeoutActivity;
  if (signature.progress !== undefined && signature.progress !== checkpoint.signature.progress) return true;
  if (signature.response === undefined) return false;
  if (checkpoint.signature.response === undefined) {
    checkpoint.signature.response = signature.response;
    checkpoint.responseArmed = false;
    checkpoint.responseStableSince = now;
    return false;
  }
  if (signature.response !== checkpoint.signature.response) {
    if (checkpoint.responseArmed) return true;
    checkpoint.signature.response = signature.response;
    checkpoint.responseStableSince = now;
    return false;
  }
  if (!checkpoint.responseArmed && now - checkpoint.responseStableSince >= run.completionDebounceMs) {
    checkpoint.responseArmed = true;
  }
  return false;
}

function copyControlFields(button: HTMLElement): string[] {
  return [button.getAttribute('aria-label'), button.getAttribute('title'), button.textContent]
    .map((value) => (value ?? '').replace(/\s+/g, ' ').trim());
}

function isCopiedSuccessText(value: string): boolean {
  return !/\b(?:not|never|wasn['’]t|couldn['’]t|failed\s+to)\s+(?:be\s+)?copied\b|\bcopy\s+failed\b/i.test(value)
    && /\b(?:copied(?:\s+to\s+(?:the\s+)?clipboard)?|response\s+copied|copy\s+successful)\b/i.test(value);
}

async function clickCopyControl(button: HTMLElement, adapter: ProviderAdapter): Promise<boolean> {
  const initialFields = copyControlFields(button);
  const success = () => Boolean(adapter.copySuccessSelector
    && (button.matches(adapter.copySuccessSelector) || button.querySelector(adapter.copySuccessSelector)));
  const initialSuccess = success();
  let copyEventObserved = false;
  let clicking = false;
  const onCopy = (event: Event) => {
    if (clicking || (event.target instanceof Node && button.contains(event.target))) copyEventObserved = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    clicking = true;
    try { button.click(); } finally { clicking = false; }
    const deadline = Date.now() + 500;
    do {
      const currentFields = copyControlFields(button);
      const copiedText = currentFields.some((value, index) => value !== initialFields[index]
        && isCopiedSuccessText(value));
      if (copyEventObserved
        || (!initialSuccess && success())
        || copiedText) return true;
      await delay(50);
    } while (Date.now() < deadline);
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}

export function findResponseControl(
  root: HTMLElement,
  roots: readonly HTMLElement[],
  selectors: SelectorChain,
  baseline: ReadonlySet<HTMLElement> = new Set(),
  allowHoverTransparent = false,
): HTMLElement | null {
  return new ResponseControlIndex(roots, { rootsAreNormalized: true })
    .find(root, selectors, baseline, allowHoverTransparent);
}

async function capture(root: HTMLElement, copyControlObserved: boolean): Promise<void> {
  if (!active || active.captureSent || active.captureInFlight || active.stopped) return;
  const capturingRun = active;
  capturingRun.captureInFlight = true;
  try {
    const pageIdentity = observeConversation(capturingRun);
    if (pageIdentity.kind === 'unsupported'
      || (capturingRun.conversationKey
        && (pageIdentity.kind !== 'conversation'
          || !conversationKeysMatch(capturingRun.conversationKey, pageIdentity.key, capturingRun.adapter.id)))) {
      throw new Error('Cannot capture an unverified or different provider conversation.');
    }
    const { id: provider } = capturingRun.adapter;
    const card = provider === 'gemini' ? geminiCompletedCard(root) : null;
    const geminiTarget = card ? geminiReportTarget(root, card) : undefined;
    if (geminiTarget !== capturingRun.geminiReportRetryTarget) {
      capturingRun.geminiReportRetryTarget = geminiTarget;
      capturingRun.reportOpenFailures = 0;
    }
    let read: ReportRead;
    try {
      read = await readReport(capturingRun.adapter, root, capturingRun.abort.signal);
    } catch (error) {
      assertCurrent(capturingRun);
      capturingRun.reportOpenFailures += 1;
      if (capturingRun.reportOpenFailures < MAX_REPORT_OPEN_ATTEMPTS) throw error;
      const snapshot = createResponseSnapshot(root);
      read = {
        snapshot,
        citations: domCitationInventory(root, capturingRun.adapter, snapshot),
        sourceWarnings: [error instanceof GeminiReportAmbiguousError
          ? 'Another Gemini report in this chat has the same title, so the full report could not be verified. This is only its reply in the conversation.'
          : `${capturingRun.adapter.label}’s full report did not open, so this is only its reply in the conversation.`],
      };
    }
    const { snapshot: initialSnapshot, citations: before, sourceWarnings } = read;
    const reportRoot = initialSnapshot.root;
    const verifiedDom = reportRoot !== root || (card !== null && sourceWarnings.length > 0);
    assertCurrent(capturingRun);
    if (pageIdentity.kind === 'conversation' && !conversationKeysMatch(pageIdentity.key,
      normalizeConversationKey(location.href, capturingRun.adapter.id), capturingRun.adapter.id)) {
      throw new Error('The provider conversation changed while opening its report.');
    }
    const title = initialSnapshot.content.querySelector('h1, h2, h3')?.textContent?.trim();
    await capturingRun.reporter.idle();
    assertCurrent(capturingRun);
    let toggle: HTMLElement | null = null;
    const sourceSelectors = reportRoot === root ? capturingRun.adapter.selectors.sourcesPanelToggle : undefined;
    if (root.isConnected && sourceSelectors) {
      const refreshedRoots = completedResponseRoots(capturingRun.adapter);
      const refreshedControls = new ResponseControlIndex(refreshedRoots, { rootsAreNormalized: true });
      const possibleToggle = refreshedControls.find(root, sourceSelectors, new Set(), true, true);
      if (possibleToggle?.isConnected) {
        const actionable = isResponseControlActionable(possibleToggle, true, root);
        if (!actionable && isModalBlockedControl(possibleToggle, root)) return;
        if (actionable) toggle = possibleToggle;
      }
    }
    let after = before;
    const grokSources = provider === 'grok' ? await captureGrokResponseSources(grokSourcesControl(root), capturingRun.abort.signal) : undefined;
    if (grokSources) {
      after = mergeCitationInventories(grokSources.sources, before);
      sourceWarnings.push(...grokSources.warnings);
    }
    const researchTrail = provider === 'grok' && !grokSources
      ? await captureGrokResearchTrail(document, toggle, 5000, capturingRun.abort.signal)
      : undefined;
    if (capturingRun.adapter.id !== 'grok' && toggle && shouldOpenSourceToggle(toggle)) {
      const initialToggleState = sourceToggleState(toggle);
      toggle.click();
      const started = Date.now();
      try {
        do {
          await delay(100);
          assertCurrent(capturingRun);
        } while (root.isConnected && Date.now() - started < 1000
          && domCitationCount(root, capturingRun.adapter) === before.length);
        if (root.isConnected) {
          const expandedSnapshot = createResponseSnapshot(root);
          after = domCitationInventory(root, capturingRun.adapter, expandedSnapshot);
        }
      } finally {
        if (toggle.isConnected) toggle.click();
      }
      if (initialToggleState === 'unknown' && after.length < before.length) after = before;
    }
    // The Gemini report and its sources were read together while we owned the panel.
    const refreshedSnapshot = !(card && reportRoot !== root) && reportRoot.isConnected ? createResponseSnapshot(reportRoot) : undefined;
    const finalContent = refreshedSnapshot && refreshedSnapshot.text.length >= initialSnapshot.text.length
      ? refreshedSnapshot.content
      : initialSnapshot.content;
    try {
      await capturingRun.reporter.idle();
      assertCurrent(capturingRun);
      const response = await sendContentMessage({
        type: 'content:capture',
        runId: capturingRun.id,
        provider: capturingRun.adapter.id,
        conversationKey: capturingRun.conversationKey,
        domMarkdown: contentToMarkdown(finalContent),
        domCitations: mergeCitationInventories(before, after),
        researchTrail,
        title,
        copyControlObserved,
        ...(verifiedDom ? { domOnly: true } : {}),
        ...(sourceWarnings.length ? { sourceWarnings } : {}),
      });
      applyProviderState(capturingRun, response?.providerState ?? {
        status: 'capturing',
        submittedAt: capturingRun.submittedAt,
        researchTimedOutAt: capturingRun.researchTimedOutAt,
        conversationKey: capturingRun.conversationKey,
      });
    } catch (error) {
      if (error instanceof ContentMessageError && error.providerState) applyProviderState(capturingRun, error.providerState);
      if (error instanceof ContentMessageError && error.code === 'invalid_transition') return;
      if (error instanceof ContentMessageError
        && ['provider_terminal', 'run_not_found', 'capture_review_required'].includes(error.code ?? '')) {
        if (active === capturingRun) stopRun(capturingRun);
        return;
      }
      throw error;
    }
    if (active === capturingRun && !capturingRun.stopped) {
      active.captureSent = true;
      capturingRun.captureFailureCount = 0;
      capturingRun.captureRetryAt = 0;
      capturingRun.reporter.cancel();
      stopMonitoring();
    }
  } catch (error) {
    if (active === capturingRun && !capturingRun.stopped) {
      capturingRun.captureFailureCount += 1;
      capturingRun.captureRetryAt = Date.now() + Math.min(60_000, 5000 * 2 ** (capturingRun.captureFailureCount - 1));
      if (capturingRun.status === 'researching' && capturingRun.submittedAt !== undefined
        && Date.now() - capturingRun.submittedAt >= RESEARCH_TIMEOUT_MS) reportTimeout();
    }
    throw error;
  } finally {
    capturingRun.captureInFlight = false;
  }
}

/** Until its query is known to be sent, a run can only adopt a chat that proves it. */
function inspectUnverifiedRun(run: ActiveRun, { kind }: ProviderPageIdentity): void {
  const { adapter } = run;
  if (kind === 'conversation' && !run.submissionAttempted) {
    requireFreshRun(run);
  } else if (kind === 'unsupported') {
    if (!run.navigationReported && !run.reporter.pending) {
      reportEventually('manual_required', `Return to the ${adapter.label} chat to continue.`, undefined, 'provider_navigation');
    }
  } else {
    run.navigationReported = false;
    if (findTrustedPageQuotaNotice(adapter, candidateResponseRoots(adapter))) {
      reportEventually('quota_exhausted', `${adapter.label} deep research limit reached.`);
    } else if (!confirmLateSubmission(run) && !run.reporter.pending && run.submission === 'attempted' && run.status === 'submitting') {
      // Nothing else is waiting on this Send, so the run would stay here without asking for attention.
      reportEventually('manual_required', UNVERIFIED_SEND);
    }
  }
}

function inspectPage(): void {
  if (!active || active.captureSent || active.stopped) return;
  const { adapter } = active;
  if (location.origin !== adapter.origin) {
    reportEventually('interrupted', 'Provider tab navigated away.');
    return;
  }
  if (active.captureInFlight || active.automation || active.submission === 'fresh_run_required') return;
  const pageIdentity = classifyProviderPage(location.href, adapter.id);
  if (!hasVerifiedSubmission(active)) {
    inspectUnverifiedRun(active, pageIdentity);
    return;
  }
  if (isSetupProviderStatus(active.status)) return;
  const now = Date.now();
  const researchTimeoutDue = active.researchTimedOutAt === undefined
    && active.status === 'researching' && active.submittedAt !== undefined
    && now - active.submittedAt >= RESEARCH_TIMEOUT_MS;
  const conversationWasBound = active.conversationKey !== undefined;
  if (active.conversationKey) {
    if (pageIdentity.kind === 'conversation'
      && !conversationKeysMatch(active.conversationKey, pageIdentity.key, adapter.id)) {
      reportEventually('interrupted', 'Provider tab navigated to a different conversation.');
      return;
    }
    if (pageIdentity.kind !== 'conversation') {
      if (!active.navigationReported) {
        reportEventually(
          'manual_required',
          `Return to the original ${adapter.label} conversation to continue monitoring.`,
          undefined,
          'provider_navigation',
        );
      }
      return;
    }
  } else if (pageIdentity.kind === 'conversation') {
    active.conversationKey = pageIdentity.key;
  }
  if (pageIdentity.kind === 'unsupported') {
    if (!active.navigationReported) {
      reportEventually(
        'manual_required',
        `Return to the ${adapter.label} conversation to continue monitoring.`,
        undefined,
        'provider_navigation',
      );
    }
    return;
  }
  active.navigationReported = false;

  const candidateRoots = candidateResponseRoots(adapter);
  const finalRoots = completedResponseRootsForCandidates(adapter, candidateRoots);
  const latestResponse = candidateRoots.at(-1) ?? null;
  const latestFinalResponse = latestResponse && finalRoots.includes(latestResponse) ? latestResponse : null;
  let plan = adapter.selectors.planApproval ? findAll(adapter.selectors.planApproval).at(-1) ?? null : null;
  if (adapter.id === 'gemini' && geminiCompletedCard(latestResponse)) plan = null;
  const streaming = findStreamingIndicator(adapter, latestResponse);
  let latestSnapshot: ResponseSnapshot | undefined;
  const getLatestSnapshot = () => {
    if (latestResponse && !latestSnapshot) latestSnapshot = createResponseSnapshot(latestResponse);
    return latestSnapshot;
  };
  const planState = active.planApproval;
  if (latestResponse) {
    planState.guards = planState.guards.filter((guard) => guard.root === latestResponse);
    if (!planState.guards.length && planState.current?.responseGuard.root === latestResponse) {
      planState.guards = [planState.current.responseGuard];
    }
  } else planState.guards = planState.guards.filter((guard) => guard.root.isConnected);
  if (planState.current && !planState.current.autoApproveAllowed && latestResponse
    && findElement(adapter.selectors.copyButton, latestResponse)) {
    // A completed response is stronger evidence than a stale control carried
    // forward from a manually reviewed plan.
    plan = null;
  }
  if (plan) {
    const guardRoot = latestResponse ?? plan;
    const rawText = guardRoot.textContent ?? '';
    let episode = planState.current;
    const responseChanged = Boolean(latestResponse && episode && episode.responseGuard.root !== latestResponse
      && (episode.confirmed || (episode.responseGuard.root !== episode.element && episode.responseGuard.root.isConnected)));
    const controlChanged = Boolean(episode?.element && episode.element !== plan);
    const newEpisode = !episode || (responseChanged && controlChanged);
    const manualRevisedPlan = Boolean(episode && responseChanged && !controlChanged
      && (episode.confirmed || rawText !== episode.rawText)
      && normalizeActivityText(rawText).length <= PLAN_APPENDED_REPORT_MIN_CHARS
      && /\b(?:research plan|proposed research steps?|plan for (?:this|the) research)\b/i.test(rawText)
      && !(latestResponse && findElement(adapter.selectors.copyButton, latestResponse)));
    const needsSnapshot = newEpisode || manualRevisedPlan || !episode
      || (!episode.confirmed && (episode.responseGuard.root !== guardRoot || episode.rawText !== rawText));
    const snapshot = needsSnapshot ? latestResponse ? getLatestSnapshot()! : createResponseSnapshot(plan) : undefined;
    if (snapshot) planSnapshotBuildCount += 1;
    const responseGuard = snapshot ? {
      root: guardRoot,
      activityText: responseActivityTextWithoutCitations(snapshot),
    } : episode!.responseGuard;
    const key = snapshot ? responseFingerprint(guardRoot, responseGuard.activityText) : episode!.key;
    if (newEpisode || manualRevisedPlan) {
      episode = {
        key,
        attempts: 0,
        lastAttemptAt: 0,
        confirmed: false,
        approvalIntent: false,
        autoApproveAllowed: newEpisode,
        rawText,
        responseGuard,
        progressBaseline: progressActivitySignature(streaming),
      };
      planState.current = episode;
      planState.guards = [responseGuard];
    }
    if (!episode) throw new Error('Could not initialize Gemini plan state.');
    episode.absentSince = undefined;
    if (!episode.confirmed && (episode.key !== key || episode.responseGuard.root !== guardRoot)) {
      // Keep the first and latest observed version of the current plan root.
      episode.key = key;
      episode.responseGuard = responseGuard;
      if (planState.guards[0]?.root !== guardRoot) planState.guards = [responseGuard];
      else if (planState.guards.length === 1) planState.guards.push(responseGuard);
      else planState.guards[1] = responseGuard;
    }
    episode.rawText = rawText;
    observePlanActivation(active, episode, plan);
  }

  // Only semantic page-level notices preempt streaming. Generic matching text in
  // the conversation, sidebar, or composer is classified in its local context.
  if (active.status !== 'capturing' && active.captureFailureCount === 0
    && findTrustedPageQuotaNotice(adapter, candidateRoots)) {
    reportEventually('quota_exhausted', `${adapter.label} deep research limit reached.`);
    return;
  }

  const episode = planState.current;
  let approvedPlan = false;
  if (plan && episode && !episode.confirmed) {
    const progressChanged = streaming
      && progressActivitySignature(streaming) !== episode.progressBaseline;
    if (progressChanged) {
      episode.confirmed = true;
      approvedPlan = true;
    } else {
      active.completionCandidate = undefined;
      const activitySnapshot = active.researchTimedOutAt !== undefined || researchTimeoutDue
        ? getLatestSnapshot()
        : undefined;
      const signature = activitySignature(latestResponse, activitySnapshot, plan);
      if (researchTimeoutDue) reportTimeout(signature);
      else if (active.researchTimedOutAt !== undefined) timedOutActivityResumed(active, signature, now);
      else if (!conversationWasBound && active.conversationKey && active.status === 'researching') {
        reportEventually('researching', undefined, active.submittedAt);
      }
      if (active.geminiAutoApprove && episode.autoApproveAllowed && episode.attempts < 3
        && now - episode.lastAttemptAt >= 1000) {
        episode.attempts += 1;
        episode.lastAttemptAt = now;
        episode.approvalIntent = true;
        plan.click();
      }
      if ((!active.geminiAutoApprove || !episode.autoApproveAllowed || episode.attempts >= 3) && active.status !== 'awaiting_user') {
        reportEventually('awaiting_user', 'Approve the Gemini research plan to continue.');
      }
      return;
    }
  }

  if (!plan && episode && !episode.confirmed) {
    const progressChanged = streaming
      && progressActivitySignature(streaming) !== episode.progressBaseline;
    if (episode.approvalIntent) episode.absentSince ??= now;
    if (progressChanged || (episode.absentSince !== undefined && now - episode.absentSince >= 5000)) {
      episode.confirmed = true;
      approvedPlan = true;
    }
  }

  if (streaming) {
    const activitySnapshot = active.researchTimedOutAt !== undefined || researchTimeoutDue
      ? getLatestSnapshot()
      : undefined;
    const signature = activitySignature(latestResponse, activitySnapshot, streaming);
    active.completionCandidate = undefined;
    if (approvedPlan || (!episode || episode.confirmed) && (active.researchTimedOutAt !== undefined
      ? timedOutActivityResumed(active, signature, now)
      : !researchTimeoutDue && ['awaiting_user', 'manual_required', 'submitting'].includes(active.status))) {
      reportEventually('researching', undefined, Date.now());
    } else if (researchTimeoutDue) {
      reportTimeout(signature);
    } else if (!conversationWasBound && active.conversationKey && active.status === 'researching') {
      reportEventually('researching', undefined, active.submittedAt);
    }
    return;
  }

  if (approvedPlan) reportEventually('researching', undefined, now);

  latestSnapshot = getLatestSnapshot();
  const baselineAllowsResponse = isNewFinalResponse(
    latestFinalResponse,
    active.finalResponseBaseline,
    latestSnapshot,
  );
  const responseSnapshot = baselineAllowsResponse ? latestSnapshot : undefined;
  const root = baselineAllowsResponse && latestFinalResponse && responseSnapshot
    && !responseStillGuardedByPlan(latestFinalResponse, responseSnapshot, planState.guards)
    ? latestFinalResponse
    : null;
  const newResponse = root;
  let signature: ActivitySignature | undefined;
  const getSignature = () => (signature ??= activitySignature(latestResponse, latestSnapshot, null));
  if (!conversationWasBound && active.conversationKey && active.status === 'researching'
    && !researchTimeoutDue && active.researchTimedOutAt === undefined) {
    reportEventually('researching', undefined, active.submittedAt);
  }
  if (active.status !== 'capturing' && isClarifyingResponse(newResponse, adapter.clarifyingPromptPattern, responseSnapshot)) {
    active.completionCandidate = undefined;
    if (active.status !== 'awaiting_user') reportEventually('awaiting_user', `${adapter.label} is asking a clarifying question.`);
    return;
  }
  if (active.status !== 'capturing' && isQuotaResponse(newResponse, adapter.quotaResponsePattern, responseSnapshot)) {
    reportEventually('quota_exhausted', `${adapter.label} deep research limit reached.`);
    return;
  }
  if (isProgressResponse(newResponse, adapter.progressResponsePattern, false, responseSnapshot)) {
    active.completionCandidate = undefined;
    if (researchTimeoutDue) reportTimeout(getSignature());
    else if (active.researchTimedOutAt !== undefined ? timedOutActivityResumed(active, getSignature())
      : ['awaiting_user', 'manual_required', 'submitting'].includes(active.status)) {
      reportEventually('researching', undefined, Date.now());
    }
    return;
  }
  const controls = new ResponseControlIndex(finalRoots, { rootsAreNormalized: true });
  const copy = root
    ? controls.find(root, adapter.selectors.copyButton, active.copyButtonBaseline, true)
    : null;
  if (active.researchTimedOutAt === undefined
    && (active.status === 'manual_required' || active.status === 'submitting') && root) {
    reportEventually('researching', undefined, Date.now());
    return;
  }
  // Copy-backed short responses are deliberately considered only after plan,
  // clarification, quota, progress, and streaming classifiers have all failed.
  const providerReportReady = adapter.id === 'gemini' && Boolean(geminiCompletedCard(root));
  const completion = evaluateStableResponse(root, Boolean(copy) || providerReportReady, active.completionCandidate, now, active.completionDebounceMs, responseSnapshot);
  active.completionCandidate = completion.candidate;
  if (researchTimeoutDue && !completion.ready) {
    active.timeoutGraceUntil ??= now + (copy ? active.completionDebounceMs : Math.max(30_000, active.completionDebounceMs * 3));
    if (!completion.candidate || now >= active.timeoutGraceUntil) reportTimeout(getSignature());
  } else if (active.researchTimedOutAt !== undefined && !completion.ready
    && timedOutActivityResumed(active, getSignature(), now)) {
    reportEventually('researching', undefined, Date.now());
    return;
  }
  if (completion.ready && root) {
    if (now < active.captureRetryAt) return;
    const sourceSelectors = adapter.selectors.sourcesPanelToggle;
    if (sourceSelectors) {
      const possibleToggle = controls.find(root, sourceSelectors, new Set(), true, true);
      if (possibleToggle?.isConnected
        && !isResponseControlActionable(possibleToggle, true, root)
        && isModalBlockedControl(possibleToggle, root)) {
        if (researchTimeoutDue) reportTimeout(getSignature());
        return;
      }
    }
    void capture(root, Boolean(copy)).catch((error) => console.error('Could not deliver captured report to the coordinator.', error));
  }
}

function runInspection(): void {
  lastInspectionAt = Date.now();
  try { inspectPage(); } catch (error) {
    console.error('Could not inspect provider response.', error);
    if (active?.status === 'researching' && active.submittedAt !== undefined
      && Date.now() - active.submittedAt >= RESEARCH_TIMEOUT_MS) reportTimeout();
  }
}

function scheduleInspection(): void {
  if (inspectionTimer !== undefined) return;
  const wait = Math.max(0, INSPECTION_THROTTLE_MS - (Date.now() - lastInspectionAt));
  inspectionTimer = window.setTimeout(() => {
    inspectionTimer = undefined;
    runInspection();
  }, wait);
}

function beginMonitoring(): void {
  if (!active || active.stopped || active.captureSent) return;
  if (observer) { scheduleInspection(); return; }
  observer = new MutationObserver(scheduleInspection);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = window.setInterval(() => {
    if (inspectionTimer === undefined && Date.now() - lastInspectionAt >= INSPECTION_THROTTLE_MS) runInspection();
  }, 2000);
  scheduleInspection();
}

function stopMonitoring(): void {
  observer?.disconnect();
  observer = undefined;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = undefined;
  if (inspectionTimer !== undefined) clearTimeout(inspectionTimer);
  inspectionTimer = undefined;
}

function stopRun(run: ActiveRun): void {
  run.stopped = true;
  run.abort.abort();
  run.reporter.cancel();
  if (active === run) stopMonitoring();
}

function runAutomation(run: ActiveRun, launchDeadline?: number): Promise<void> {
  // A repeated start waits for the setup in progress, so the provider's tab stays in front until it ends.
  if (!run.automation && !run.submissionAttempted && !run.manualSetup && !run.stopped && !run.captureSent
    && isSetupProviderStatus(run.status)) {
    run.automation = traceAutomation(run, launchDeadline).finally(() => {
      run.automation = undefined;
      if (active === run) beginMonitoring();
    });
  }
  return run.automation ?? Promise.resolve();
}

async function traceAutomation(run: ActiveRun, launchDeadline?: number): Promise<void> {
  const { steps, record } = collectLaunchSteps();
  const modelPicker = chatGptModelPicker(record);
  const deadline = new AbortController();
  const timer = launchDeadline === undefined ? undefined : setTimeout(() => deadline.abort(), Math.max(0, launchDeadline - Date.now()));
  record({ stage: 'attachment', outcome: 'found' });
  let clicked = false;
  try {
    clicked = await automate(run, record, AbortSignal.any([run.abort.signal, deadline.signal]), modelPicker, launchDeadline);
    if (clicked) await confirmSubmission(run, record);
  }
  catch (error) {
    const timedOut = deadline.signal.aborted || (launchDeadline !== undefined && Date.now() >= launchDeadline);
    record({ stage: 'result', outcome: run.abort.signal.aborted ? 'stopped' : timedOut ? 'timed_out' : 'failed' });
    if (active === run && !run.stopped) {
      if (clicked) {
        if (!(error instanceof ContentMessageError)) reportEventually('manual_required', UNVERIFIED_SEND);
      } else if (error instanceof ContentMessageError && run.submissionAttempted) {
        const restored = await modelPicker.restore(AbortSignal.any([run.abort.signal, AbortSignal.timeout(MODEL_RESTORE_TIMEOUT_MS)]));
        if (!restored && active === run && run.status === 'submitting') {
          reportEventually('manual_required', `${UNVERIFIED_SEND} ${MODEL_NOT_RESTORED}`);
        }
      } else {
        const page = classifyProviderPage(location.href, run.adapter.id);
        if (!timedOut && !run.submissionAttempted && page.kind === 'conversation') {
          await stopBeforeSend(run, modelPicker, CHAT_ALREADY_STARTED, 'fresh_run_required');
        } else if (!timedOut && !run.submissionAttempted && page.kind === 'unsupported') {
          await stopBeforeSend(run, modelPicker, `Return to the new ${run.adapter.label} chat to continue setup.`, 'provider_navigation');
        } else if (error instanceof ContentMessageError) {
          // The coordinator refused a setup report and kept its own state, so its next start runs setup again.
          await modelPicker.restore(AbortSignal.any([run.abort.signal, AbortSignal.timeout(MODEL_RESTORE_TIMEOUT_MS)]));
        } else {
          const detail = timedOut ? SETUP_TIMED_OUT : 'Automatic setup could not finish. Check the provider tab before sending.';
          await stopBeforeSend(run, modelPicker, detail, 'automatic_send_blocked');
        }
      }
    }
    if (!timedOut) throw error;
  }
  finally {
    if (timer !== undefined) clearTimeout(timer);
    void sendContentMessage({ type: 'content:launch-trace', runId: run.id, provider: run.adapter.id, steps });
  }
}

function observeManualSend(event: MouseEvent | KeyboardEvent): void {
  const run = active;
  if (!event.isTrusted || !run || run.stopped || run.captureSent || run.automation
    || (run.status !== 'manual_required' && run.manualSetup !== 'required' && run.manualSetup !== 'retryable')
    || hasVerifiedSubmission(run) || run.submission === 'fresh_run_required'
    || classifyProviderPage(location.href, run.adapter.id).kind !== 'entry' || !(event.target instanceof Node)) return;
  const { selectors } = run.adapter;
  const composer = findElement([...selectors.composer, ...selectors.composerFallback ?? []]);
  if (!composer || !draftMatches(composer, run.submittedQuery)) return;
  if (event instanceof KeyboardEvent) {
    if (event.key !== 'Enter' || event.isComposing || event.repeat || event.shiftKey || event.altKey
      || !composer.contains(event.target)) return;
  } else if (!findElement(selectors.submitButton)?.contains(event.target)) return;

  markSubmissionAttempted(run);
  run.automation = confirmSubmission(run).catch(() => undefined).finally(() => {
    run.automation = undefined;
    if (active === run) beginMonitoring();
  });
}

async function start(event: Extract<BackgroundEvent, { type: 'content:start' }>): Promise<void> {
  if (event.launchDeadline !== undefined && Date.now() >= event.launchDeadline) return;
  if (active?.id === event.runId) {
    if (active.captureSent || active.submission === 'fresh_run_required') return;
    if (active.stopped) {
      active = undefined;
    } else {
      if (!event.resumeOnly && isSetupProviderStatus(event.status) && !active.submissionAttempted
        && active.manualSetup !== 'required') {
        // The coordinator returns to setup only after a recorded detour.
        const restored = active.status === 'manual_required' && active.submittedAt === undefined;
        // This block's report has settled and the coordinator is still in setup, so it never accepted the block.
        const unacknowledged = active.manualSetup === 'retryable' && !active.automation && !active.reporter.pending;
        if (restored || unacknowledged) active.manualSetup = undefined;
        applyProviderState(active, { status: event.status, submittedAt: event.submittedAt,
          researchTimedOutAt: event.researchTimedOutAt, conversationKey: event.conversationKey });
      }
      active.conversationKey ??= normalizeConversationKey(event.conversationKey, active.adapter.id);
      observeConversation(active);
      beginMonitoring();
      if (event.resumeOnly || active.submissionAttempted || active.manualSetup) return;
      await runAutomation(active, event.launchDeadline);
      return;
    }
  }
  if (active) stopRun(active);
  const adapter = ADAPTERS[event.provider];
  const existingCandidates = candidateResponseRoots(adapter);
  const existingRoots = completedResponseRootsForCandidates(adapter, existingCandidates);
  const latestExistingResponse = existingCandidates.at(-1) ?? null;
  const streaming = findStreamingIndicator(adapter, latestExistingResponse);
  const plan = adapter.id === 'chatgpt' ? latestChatGptCard() : adapter.selectors.planApproval && findElement(adapter.selectors.planApproval);
  const setup = isSetupProviderStatus(event.status);
  const submission = submissionState(event);
  const verified = submission === 'confirmed' || submission === undefined;
  const inConversation = classifyProviderPage(location.href, adapter.id).kind === 'conversation';
  const chatAlreadyStarted = submission === 'pending' && inConversation;
  // Its answer can already be on the page after a reload.
  const attemptedHere = submission === 'attempted' && inConversation;
  const providerReportObserved = adapter.id === 'claude' ? isClaudeReportComplete(latestExistingResponse)
    : adapter.id === 'gemini' ? Boolean(geminiCompletedCard(latestExistingResponse))
    : adapter.id === 'grok' && isGrokReportComplete(latestExistingResponse);
  const resumedSubmissionConfirmed = verified && event.status === 'submitting'
    && (Boolean(streaming) || Boolean(plan) || providerReportObserved);
  // A pending snapshot from a reloaded tab can lose a race to a recorded Send.
  const resumeExistingResponse = attemptedHere || chatAlreadyStarted
    || (verified && ((!setup && event.status !== 'submitting') || resumedSubmissionConfirmed));
  const latestExistingIsCompleted = latestExistingResponse !== null && existingRoots.includes(latestExistingResponse);
  const baseQuery = event.appendString.trim() ? `${event.query}\n${event.appendString}` : event.query;
  const run: ActiveRun = {
    id: event.runId, adapter,
    baseQuery,
    // Setup chooses Grok's mode again, so it starts from the plain query.
    submittedQuery: (setup ? undefined : event.submittedQuery) ?? baseQuery,
    geminiAutoApprove: event.geminiAutoApprove,
    completionDebounceMs: event.completionDebounceMs,
    status: event.status,
    submittedAt: event.submittedAt ?? (event.status === 'researching' ? Date.now() : undefined),
    submission,
    researchTimedOutAt: event.researchTimedOutAt,
    conversationKey: normalizeConversationKey(event.conversationKey, adapter.id),
    captureSent: event.captureAccepted === true,
    stopped: false, abort: new AbortController(), captureInFlight: false, captureFailureCount: 0, captureRetryAt: 0, reportOpenFailures: 0,
    finalResponseBaseline: createFinalResponseBaseline(
      resumeExistingResponse && latestExistingIsCompleted ? [] : existingRoots,
    ),
    copyButtonBaseline: new Set(resumeExistingResponse ? [] : findAll(adapter.selectors.copyButton, document, HOVER_COPY_VISIBILITY)),
    submissionAttempted: submission === 'attempted' || (!setup && verified),
    cardBaseline: null,
    userMessageBaseline: new Set(),
    timeoutActivity: { phase: 'hydrating' },
    planApproval: { guards: [] },
    navigationReported: false,
    reporter: new ProviderReporter((request, response) => {
      const snapshot = response?.providerState ?? {
        status: request.status,
        submittedAt: request.submittedAt,
        researchTimedOutAt: request.status === 'researching' ? undefined : run.researchTimedOutAt,
        conversationKey: request.reason === 'fresh_run_required' ? undefined : request.conversationKey ?? run.conversationKey,
      };
      applyProviderState(run, {
        ...snapshot,
        submission: snapshot.submission ?? (request.reason === 'submission_confirmed' ? 'confirmed'
          : request.reason === 'submission_attempted' ? 'attempted'
            : request.reason === 'fresh_run_required' ? 'fresh_run_required' : undefined),
      });
    }, (error) => {
      if (active !== run) return;
      if (error.providerState) applyProviderState(run, error.providerState);
      if (error.code === 'provider_terminal' || error.code === 'run_not_found'
        || error.code === 'capture_review_required') stopRun(run);
    }),
  };
  active = run;
  observeConversation(run);
  if (isTerminalProviderStatus(event.status) || submission === 'fresh_run_required') { stopRun(run); return; }
  beginMonitoring();
  if (chatAlreadyStarted) {
    requireFreshRun(run);
    return;
  }
  if (!setup || event.resumeOnly) {
    if (event.status === 'submitting' && !run.captureSent) {
      if (resumedSubmissionConfirmed) reportEventually('researching', undefined, Date.now());
      else if (!attemptedHere || !confirmLateSubmission(run)) reportEventually('manual_required', UNVERIFIED_SEND);
    }
    return;
  }
  await runAutomation(run, event.launchDeadline);
}

export const providerContentTestHooks = {
  planGuardCount: () => active?.planApproval.guards.length ?? 0,
  planSnapshotBuildCount: () => planSnapshotBuildCount,
};

export default defineContentScript({
  matches: ['https://chatgpt.com/*', 'https://claude.ai/*', 'https://gemini.google.com/*', 'https://grok.com/*'],
  runAt: 'document_idle',
  main(ctx) {
    const provider = providerFromLocation(location);
    if (!provider) return;
    const invalidated = new AbortController();
    const handleMessage = async (message: BackgroundEvent) => {
      if (message.type === 'content:ping' && message.provider === provider) return { ok: true };
      if (message.type === 'content:check-launch' && message.provider === provider) {
        return checkLaunch(ADAPTERS[provider], invalidated.signal, message.useExistingDraft);
      }
      if (message.type === 'chatgpt:check-plan-owner' && provider === 'chatgpt') {
        if (!active || active.id !== message.runId || active.stopped || active.captureSent
          || !active.submissionAttempted || !hasVerifiedSubmission(active)) return undefined;
        const page = observeConversation(active);
        if (page.kind !== 'conversation' || !conversationKeysMatch(active.conversationKey, page.key, provider)
          || !conversationKeysMatch(page.key, message.conversationKey, provider)) return undefined;
        const card = latestChatGptCard();
        return card ? identifyChatGptCard(card) : undefined;
      }
      if (message.type === 'content:start' && message.provider === provider) {
        const attachment = start(message).catch((error) => console.error('Provider startup could not finish.', error));
        // Releasing the active tab before initial setup completes can hide Send.
        if (message.awaitLaunch) await attachment;
        return { ok: true };
      }
      if (message.type === 'capture:dom-current' && message.provider === provider) {
        return currentResponseSnapshot(ADAPTERS[provider], message.runId, message.conversationKey);
      }
      if (message.type === 'capture:copy-now') {
        if (!active || active.stopped) throw new Error('Provider copy request arrived after monitoring stopped.');
        if (Date.now() >= message.expiresAt) throw new Error('Provider copy request expired before delivery.');
        const pageIdentity = observeConversation(active);
        const expectedJobId = `${active.id}:${active.adapter.id}`;
        const entryFallback = pageIdentity.kind === 'entry'
          && !active.conversationKey && !message.conversationKey;
        const conversationVerified = pageIdentity.kind === 'conversation'
          && conversationKeysMatch(message.conversationKey, pageIdentity.key, active.adapter.id)
          && conversationKeysMatch(active.conversationKey, pageIdentity.key, active.adapter.id);
        if (message.jobId !== expectedJobId || (!entryFallback && !conversationVerified)) {
          throw new Error('Provider copy rejected because the conversation changed.');
        }
        const roots = completedResponseRoots(active.adapter);
        const root = roots.at(-1) ?? null;
        const button = root ? findResponseControl(root, roots, active.adapter.selectors.copyButton, new Set(), true) : null;
        if (!button || !isResponseControlActionable(button, true, root ?? undefined)) {
          throw new Error('Provider copy button is unavailable.');
        }
        if (Date.now() >= message.expiresAt || active.stopped) {
          throw new Error('Provider copy request expired before the copy control was activated.');
        }
        return { ok: true, copyConfirmed: await clickCopyControl(button, active.adapter) };
      }
      if (message.type === 'content:stop' && active?.id === message.runId) {
        stopRun(active);
        return { ok: true };
      }
      return undefined;
    };
    // The research frame answers this request. An async listener in the top
    // document would otherwise race it with an empty response.
    const listener = (message: BackgroundEvent) => message.type === 'chatgpt:read-plan-report' ? undefined : handleMessage(message);
    browser.runtime.onMessage.addListener(listener);
    ctx?.addEventListener(document, 'click', observeManualSend, { capture: true });
    ctx?.addEventListener(document, 'keydown', observeManualSend, { capture: true });
    ctx?.onInvalidated(() => {
      invalidated.abort();
      browser.runtime.onMessage.removeListener(listener);
      if (active) stopRun(active);
    });
    const hello = () => sendContentMessage({ type: 'content:hello', provider, url: location.href });
    void hello();
  },
});
