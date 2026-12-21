import { ADAPTERS } from './adapters';
import { db } from './db';
import { INSERTION_METHODS, LAUNCH_OUTCOMES, LAUNCH_STAGES, MAX_LAUNCH_STEPS, type LaunchStep } from './launch-trace';
import { PROVIDERS, type ProviderId, type ArtifactSaveDestination, type ArtifactSaveFallbackReason, type CaptureMethod } from './types';

export const MAX_EVENTS = 200;
type EventName =
  | 'launch.step' | 'request.failure' | 'capture.accept' | 'capture.claim' | 'capture.cancel' | 'capture.retry' | 'capture.pause' | 'capture.failure'
  | 'capture.commit' | 'capture.requeue' | 'capture.scan_failed' | 'capture.degraded'
  | 'capture.pause_failed' | 'capture.storage_failed' | 'capture.clipboard_fallback' | 'capture.stale'
  | 'save.prepare_failed' | 'save.folder_unverified' | 'save.folder_failed' | 'save.download_unverified'
  | 'save.download_failed' | 'save.download_interrupted' | 'run.settlement_failed'
  | 'sweep.failure' | 'run.complete' | 'notification.failure' | 'panel.failure'
  | 'save.queued' | 'save.start' | 'save.verify' | 'save.fallback' | 'save.superseded'
  | 'save.saved' | 'save.failed' | 'save.uncertain' | 'save.confirmed' | 'save.dismissed'
  | 'save.receipt_failed' | 'save.worker_failed' | 'save.check_failed' | 'save.retry';

interface Context {
  runId?: string;
  provider?: ProviderId;
  attemptId?: string;
  destination?: ArtifactSaveDestination;
  reason?: ArtifactSaveFallbackReason;
  method?: CaptureMethod;
  attempt?: number;
  elapsedMs?: number;
}

export interface DiagnosticEvent extends Context {
  at: number;
  event: EventName;
  error?: string;
  launch?: LaunchStep & { adapterVersion: string; checkId?: string; selector?: string };
}

// Never serialize an exception, message, stack, run, job, URL, or clipboard value.
const errorNames = new Set(['AbortError', 'QuotaExceededError', 'NotAllowedError', 'NotFoundError',
  'DataCloneError', 'InvalidStateError', 'SecurityError', 'TimeoutError', 'VersionError',
  'UnknownError', 'ConstraintError', 'TransactionInactiveError', 'TypeError', 'NetworkError']);
export function errorKind(error: unknown): string {
  return error instanceof Error && errorNames.has(error.name) ? error.name : 'Error';
}

function shortId(value?: string): string | undefined {
  return value && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value) ? value.slice(0, 8) : undefined;
}

async function append(entries: DiagnosticEvent[]): Promise<void> {
  if (!entries.length) return;
  const tx = (await db()).transaction('diagnostics', 'readwrite');
  try {
    let key = 0;
    for (const entry of entries) key = await tx.store.add(entry);
    if (key > MAX_EVENTS) await tx.store.delete(IDBKeyRange.upperBound(key - MAX_EVENTS));
    await tx.done;
  } catch {
    await tx.done.catch(() => undefined);
    console.warn('Could not store local diagnostic events.');
  }
}

export function trace(event: EventName, context: Context = {}, error?: unknown): void {
  const { runId, provider, attemptId, destination, attempt, elapsedMs, reason, method } = context;
  const entry: DiagnosticEvent = {
    at: Date.now(), event, runId: shortId(runId), attemptId: shortId(attemptId),
    provider: provider && PROVIDERS.includes(provider) ? provider : undefined,
    destination: destination === 'directory' || destination === 'downloads' ? destination : undefined,
    reason: reason && ['permission_required', 'directory_unavailable', 'write_failed'].includes(reason) ? reason : undefined,
    method: method && ['copy+dom', 'copy_only', 'dom_only'].includes(method) ? method : undefined,
    attempt: Number.isFinite(attempt) ? attempt : undefined,
    elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : undefined,
    error: error === undefined ? undefined : errorKind(error),
  };
  if (entry.error) console.error(`Research pipeline ${event}`, entry);
  void append([entry]).catch(() => console.warn('Local diagnostics unavailable.', entry));
}

export async function traceLaunch(id: string, provider: ProviderId, dryRun: boolean, steps: unknown): Promise<void> {
  const identifier = shortId(id);
  if (!identifier || !PROVIDERS.includes(provider) || !Array.isArray(steps)) return;
  const adapter = ADAPTERS[provider];
  const at = Date.now();
  const entries: DiagnosticEvent[] = [];
  for (const candidate of steps.slice(-MAX_LAUNCH_STEPS) as Partial<LaunchStep>[]) {
    if (!candidate || !candidate.stage || !LAUNCH_STAGES.includes(candidate.stage)
      || !candidate.outcome || !LAUNCH_OUTCOMES.includes(candidate.outcome)) continue;
    const { stage, outcome, insertion, selectorIndex, elapsedMs } = candidate;
    const chain = stage === 'attachment' || stage === 'draft' || stage === 'modePrerequisite' || stage === 'expertModel' || stage === 'result'
      ? undefined : stage === 'composer' ? [...adapter.selectors.composer, ...adapter.selectors.composerFallback ?? []]
        : adapter.selectors[stage];
    const selector = typeof selectorIndex === 'number' && Number.isInteger(selectorIndex) ? chain?.[selectorIndex] : undefined;
    entries.push({
      at,
      event: 'launch.step',
      provider,
      runId: dryRun ? undefined : identifier,
      launch: {
        adapterVersion: adapter.version,
        checkId: dryRun ? identifier : undefined,
        stage, outcome,
        insertion: insertion && INSERTION_METHODS.includes(insertion) ? insertion : undefined,
        elapsedMs: typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs <= 120_000
          ? elapsedMs : undefined,
        selectorIndex: selector ? selectorIndex : undefined,
        // Match evidence is reconstructed from extension code. DOM attributes never enter the log.
        selector: selector?.kind === 'aria' ? [selector.kind, selector.role, selector.name?.toString()].filter(Boolean).join(' ')
          : selector ? `${selector.kind} ${selector.value}` : undefined,
      },
    });
  }
  await append(entries).catch(() => console.warn('Local launch diagnostics unavailable.'));
}

export async function readDiagnostics() {
  const engine = globalThis.navigator?.userAgent.match(/\b(?:Headless)?(Chrome|Firefox)\/(\d+(?:\.\d+)*)/);
  const database = await db();
  const [events, jobs, queued, leased, paused, orphaned] = await Promise.all([
    database.getAll('diagnostics'), database.getAll('saves'),
    ...['queued', 'leased', 'paused', 'orphaned'].map((state) => database.countFromIndex('jobs', 'by-state', state)),
  ]);
  return {
    version: browser.runtime.getManifest().version, databaseVersion: database.version,
    browserEngine: engine ? `${engine[1] === 'Chrome' ? 'Chromium' : 'Firefox'}/${engine[2]}` : undefined,
    capturedAt: Date.now(), pending: { saves: jobs.length, queued, leased, paused, orphaned },
    saves: jobs.map((job) => ({
      attemptId: shortId(job.id), runId: shortId(job.runId),
      provider: PROVIDERS.includes(job.provider) ? job.provider : undefined,
      state: job.destination === 'directory' ? 'folder' : job.destination === 'downloads' ? 'download' : 'queued',
      ageMs: Date.now() - job.createdAt,
    })),
    events,
  };
}
