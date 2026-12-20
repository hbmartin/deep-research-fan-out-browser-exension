import { ADAPTERS } from './adapters';
import { buildArtifact } from './artifacts';
import { db, getCapture, getRun, newSave, putRun } from './db';
import { trace } from './diagnostics';
import { createPlatform } from './platform';
import {
  classifyDirectoryError, getReportDirectoryConfig, isReportFileEmpty, markReportDirectoryNeedsReconnect,
  markReportDirectoryWriteFailure, queryDirectoryPermission, UnverifiedWriteError, writeUniqueMarkdown,
} from './report-storage';
import { loadSettings } from './settings';
import {
  isTerminalProviderStatus, type ArtifactSaveReceipt, type FileDelivery,
  type ProviderId, type ProviderRun, type SaveJob,
} from './types';

type Outcome = 'saved' | 'uncertain' | 'failed';
type Lock = <T>(runId: string, operation: () => Promise<T>) => Promise<T>;
type SaveAction = 'confirm' | 'dismiss' | 'copy' | 'save';
class Superseded extends Error {}

const MAX_SAVE_ATTEMPTS = 3;
// Shorter than the one-minute sweep that drives the retries.
const RETRY_DELAY_MS = 30_000;

/** Spacing attempts keeps worker restarts and unrelated download events from using them up. */
function attemptIsDue(attemptedAt: number | undefined): boolean {
  return attemptedAt === undefined || Math.abs(Date.now() - attemptedAt) >= RETRY_DELAY_MS;
}

function owns(item: ProviderRun | undefined, job: SaveJob): item is ProviderRun {
  return item?.delivery?.attemptId === job.id && item.artifactRevision === job.revision
    && item.captureId === job.captureId;
}

function context(job: SaveJob) {
  return { runId: job.runId, provider: job.provider, attemptId: job.id, destination: job.destination,
    elapsedMs: Date.now() - job.createdAt };
}

function projection(job: SaveJob, state: FileDelivery['state']): FileDelivery {
  return { attemptId: job.id, state, destination: job.destination, path: job.actualRelativePath ?? job.requestedRelativePath };
}

async function folderWriteIsEmpty(job: SaveJob): Promise<boolean> {
  if (job.destination !== 'directory' || job.folderWrite?.phase !== 'before-close' || !job.actualRelativePath) return false;
  const config = await getReportDirectoryConfig().catch(() => undefined);
  return !!config?.selectionId && config.selectionId === job.folderWrite.selectionId
    && isReportFileEmpty(config.handle, job.actualRelativePath);
}

export function createSaveQueue(lock: Lock, publish: () => Promise<void>) {
  const active = new Map<string, Promise<void>>();
  // Retain known outcomes in this worker while IndexedDB refuses the transition.
  const results = new Map<string, { job: SaveJob; outcome: Outcome; at: number }>();
  const pendingRequeues = new Map<string, SaveJob>();
  const recheck = new Set<string>();
  const downloadLookups = new Map<string, { downloadId?: number; changed: boolean }>();

  async function change(runId: string, provider: ProviderId, action: SaveAction, attemptId?: string) {
    const job = await lock(runId, async () => {
      const run = await getRun(runId);
      const item = run?.providerRuns[provider];
      if (!run || !item) throw new Error('Run not found.');
      const current = item.delivery;
      // A stale “Save another copy” click cannot become a fresh “Save again”
      // after another panel confirms or dismisses the warning.
      const resolvingWarning = action !== 'save';
      const warningOpen = current?.state === 'uncertain';
      if (current?.attemptId !== attemptId || current?.state === 'queued' || current?.state === 'saving'
        || resolvingWarning !== warningOpen) {
        throw new Error('File status changed. Check the latest save in history.');
      }
      if (current && (action === 'confirm' || action === 'dismiss')) {
        current.state = action === 'confirm' ? 'confirmed' : 'dismissed';
        await putRun(run);
        trace(action === 'confirm' ? 'save.confirmed' : 'save.dismissed', { runId, provider, attemptId });
        return;
      }
      if (!isTerminalProviderStatus(item.status) || item.captureRecoveryInProgress) {
        throw new Error('Wait for the provider to finish before saving.');
      }
      if (item.captureId) {
        const capture = await getCapture(item.captureId);
        if (!capture) throw new Error('The report is unavailable.');
        item.artifactRevision = capture.revision;
      }
      const next = newSave(run, item);
      await putRun(run, [next]);
      trace('save.queued', context(next));
      return next;
    });
    if (job) void schedule(job.id);
    await publish();
  }

  // The run lock protects only local changes, never a browser call or a file stream.
  async function begin(job: SaveJob): Promise<void> {
    await lock(job.runId, async () => {
      const run = await getRun(job.runId);
      const item = run?.providerRuns[job.provider];
      if (!run || !owns(item, job) || item.delivery?.state !== 'queued') throw new Superseded();
      item.delivery = projection(job, 'saving');
      await putRun(run, [job]);
    });
    trace('save.start', context(job));
    void publish().catch((error) => trace('panel.failure', context(job), error));
  }

  /** Repeats a rejected update once, because a transient storage error should not decide a save. */
  async function commitTwice(job: SaveJob, commit: () => Promise<void>): Promise<void> {
    await commit().catch((error) => {
      if (error instanceof Superseded) throw error;
      trace('save.receipt_failed', context(job), error);
      return commit();
    });
  }

  // Chromium can finish closing a stream after the worker disconnects.
  async function beginFolderClose(job: SaveJob, selectionId: string): Promise<void> {
    const folderWrite = { selectionId, phase: 'closing' } as const;
    await commitTwice(job, () => lock(job.runId, async () => {
      const item = (await getRun(job.runId))?.providerRuns[job.provider];
      if (!owns(item, job) || item.delivery?.state !== 'saving') throw new Superseded();
      await (await db()).put('saves', { ...job, folderWrite });
    }));
    job.folderWrite = folderWrite;
  }

  // Nothing was written, so a restart must not go looking for a file.
  async function requeue(job: SaveJob): Promise<void> {
    job.destination = undefined;
    job.requestedRelativePath = undefined;
    job.actualRelativePath = undefined;
    job.folderWrite = undefined;
    job.downloadId = undefined;
    job.downloadUrl = undefined;
    job.lookupAttempts = undefined;
    job.lookupAttemptedAt = undefined;
    pendingRequeues.set(job.id, job);
    // The worker may stop before the next sweep, and this update exists only in its memory.
    await commitTwice(job, () => lock(job.runId, async () => {
      const run = await getRun(job.runId);
      const item = run?.providerRuns[job.provider];
      if (!run || !owns(item, job)) throw new Superseded();
      item.delivery = projection(job, 'queued');
      await putRun(run, [job]);
    }));
    pendingRequeues.delete(job.id);
  }

  async function retry(job: SaveJob): Promise<void> {
    job.attempts = (job.attempts ?? 0) + 1;
    job.attemptedAt = Date.now();
    if (job.route === 'folder-only' || job.attempts >= MAX_SAVE_ATTEMPTS) {
      await finish(job, 'failed');
      return;
    }
    trace('save.retry', { ...context(job), attempt: job.attempts });
    await requeue(job);
    await publish();
  }

  async function finish(job: SaveJob, outcome: Outcome, at = Date.now()) {
    results.set(job.id, { job, outcome, at });
    const applied = await lock(job.runId, async () => {
      const run = await getRun(job.runId);
      const item = run?.providerRuns[job.provider];
      if (!run || !owns(item, job)) {
        await (await db()).delete('saves', job.id);
        return false;
      }
      item.delivery = projection(job, outcome);
      if (outcome === 'saved') {
        const receipt: ArtifactSaveReceipt = {
          artifactRevision: job.revision, savedAt: at, destination: job.destination!,
          requestedRelativePath: job.requestedRelativePath!, actualRelativePath: job.actualRelativePath,
          downloadId: job.downloadId, fallbackReason: job.fallbackReason,
        };
        item.saveReceipt = receipt;
      }
      await putRun(run, [], job.id);
      return true;
    });
    results.delete(job.id);
    if (!applied) {
      trace('save.superseded', context(job));
      return;
    }
    trace(`save.${outcome}`, context(job));
    if (outcome !== 'saved') {
      const label = ADAPTERS[job.provider].label;
      void createPlatform().notify(`file:${job.id}`,
        outcome === 'failed' ? `${label} file save failed` : `Check the ${label} file`,
        outcome === 'failed' ? 'Try saving again from history.' : 'Open history to confirm, save another copy or dismiss.',
      ).catch((error) => trace('notification.failure', context(job), error));
    }
    await publish();
    return true;
  }

  async function verify(job: SaveJob) {
    trace('save.verify', context(job));
    const downloadUrl = job.downloadUrl;
    if (!downloadUrl) {
      trace('save.folder_unverified', context(job));
      await finish(job, 'uncertain');
      return;
    }
    const checkDownload = () => createPlatform().downloadState(downloadUrl, job.downloadId)
      .catch((error) => {
        trace('save.check_failed', context(job), error);
        return 'missing' as const;
      });
    const lookup = { downloadId: job.downloadId, changed: false };
    downloadLookups.set(job.id, lookup);
    let outcome: Awaited<ReturnType<typeof checkDownload>>;
    try {
      outcome = await checkDownload();
      if (outcome === 'missing' && lookup.changed) outcome = await checkDownload();
    } finally {
      downloadLookups.delete(job.id);
    }
    if (outcome === 'saving') return;
    if (outcome === 'missing') {
      if (job.lookupAttempts === undefined) {
        // Older jobs with an ID used the same counter after resetting it on start.
        // A URL alone gives no evidence about which stage used the old counter.
        job.lookupAttempts = job.downloadId === undefined ? 0 : job.attempts ?? 0;
        if (job.downloadId !== undefined) job.lookupAttemptedAt = job.attemptedAt;
      }
      // The browser may still be loading its history. Completion events also check again.
      if (!attemptIsDue(job.lookupAttemptedAt)) return;
      job.lookupAttempts += 1;
      job.lookupAttemptedAt = Date.now();
      if (job.lookupAttempts < MAX_SAVE_ATTEMPTS) {
        trace('save.retry', { ...context(job), attempt: job.lookupAttempts });
        await (await db()).put('saves', job);
        return;
      }
    }
    if (outcome === 'failed') trace('save.download_interrupted', context(job));
    else if (outcome !== 'saved') trace('save.download_unverified', context(job));
    await finish(job, outcome === 'missing' ? 'uncertain' : outcome);
  }

  async function deliver(job: SaveJob) {
    const run = await getRun(job.runId);
    const item = run?.providerRuns[job.provider];
    if (!run || !owns(item, job)) throw new Superseded();
    const capture = await getCapture(job.captureId);
    if (job.captureId && capture?.revision !== job.revision) {
      await finish(job, 'failed');
      return;
    }
    let artifact: string;
    try {
      const settings = await loadSettings();
      artifact = buildArtifact(run, item, capture, { includeSourceSnippets: settings.includeSourceSnippets });
    } catch (error) {
      trace('save.prepare_failed', context(job), error);
      await retry(job);
      return;
    }
    const filename = capture ? `${job.provider}.md` : `FAILED-${job.provider}.md`;
    const folderOnly = job.route === 'folder-only';
    // A legacy queued fallback can also be a retry after both destinations failed.
    const legacyFallback = job.route === undefined && job.fallbackReason !== undefined;
    const config = job.fallbackReason === undefined ? await getReportDirectoryConfig().catch((error) => {
      job.fallbackReason = 'directory_unavailable';
      trace('save.fallback', context(job), error);
      return undefined;
    }) : undefined;
    let authorizationFailed = false;
    const authorize = async (operation: () => Promise<void>) => {
      try { await operation(); }
      catch (error) { authorizationFailed = true; throw error; }
    };
    const selectionId = config?.selectionId;
    if (config && selectionId) {
      const markProblem = () => {
        const update = job.fallbackReason === 'write_failed'
          ? markReportDirectoryWriteFailure(config) : markReportDirectoryNeedsReconnect(config, true);
        void update.catch((error) => trace('save.check_failed', context(job), error));
      };
      const permissionGranted = await queryDirectoryPermission(config.handle) === 'granted';
      if (permissionGranted) {
        let paths: Awaited<ReturnType<typeof writeUniqueMarkdown>> | undefined;
        let staged = false;
        try {
          paths = await writeUniqueMarkdown(config.handle, run.reportFolder, filename, artifact, async (path) => {
            job.destination = 'directory';
            job.folderWrite = { selectionId, phase: 'before-close' };
            job.actualRelativePath = path;
            job.requestedRelativePath = `${run.reportFolder}/${filename}`;
            await authorize(() => begin(job));
          }, () => {
            staged = true;
            return authorize(() => beginFolderClose(job, selectionId));
          });
        } catch (error) {
          if (authorizationFailed) {
            if (!staged || error instanceof Superseded) throw error;
            // Local storage failed, not the folder, and the file was never closed.
            // Counting the attempt limits how many empty files this can leave.
            trace('save.receipt_failed', context(job), error);
            await retry(job);
            return;
          }
          const unverified = error instanceof UnverifiedWriteError;
          const reason = unverified ? error.cause : error;
          trace('save.folder_failed', context(job), reason);
          job.fallbackReason = classifyDirectoryError(reason);
          if (unverified) {
            markProblem();
            await finish(job, 'uncertain');
            return;
          }
        }
        if (paths) {
          Object.assign(job, paths);
          if (await finish(job, 'saved')) {
            await markReportDirectoryNeedsReconnect(config, false).catch(() => undefined);
          }
          return;
        }
      } else job.fallbackReason = 'permission_required';
      markProblem();
      if (!folderOnly) {
        trace('save.fallback', { ...context(job), reason: job.fallbackReason });
        if (permissionGranted) {
          job.route = 'downloads-only';
          await requeue(job);
        }
      }
    }
    if (folderOnly) {
      await finish(job, 'failed');
      return;
    }
    job.destination = 'downloads';
    job.requestedRelativePath = `${run.downloadFolder}/${filename}`;
    const started = await createPlatform().downloadText(job.requestedRelativePath, artifact, async (url) => {
      job.downloadUrl = url;
      job.lookupAttempts = 0;
      await begin(job);
    });
    if ('error' in started) {
      trace('save.download_failed', context(job), started.error);
      job.fallbackReason = undefined;
      if (legacyFallback && (job.attempts ?? 0) + 1 >= MAX_SAVE_ATTEMPTS) {
        job.route = 'folder-only';
        job.attemptedAt = undefined;
        await requeue(job);
        recheck.add(job.id);
        return;
      }
      // The next ordinary attempt starts with the folder again.
      job.route = undefined;
      await retry(job);
      return;
    }
    job.downloadId = started.id;
    // The blob URL is already durable if the ID write or this worker fails.
    await (await db()).put('saves', job).catch((error) => trace('save.receipt_failed', context(job), error));
    await verify(job);
  }

  async function process(id: string) {
    const stored = await (await db()).get('saves', id);
    if (!stored) {
      pendingRequeues.delete(id);
      results.delete(id);
      return;
    }
    const queued = pendingRequeues.get(id);
    const job = queued ?? stored;
    try {
      const result = results.get(id);
      if (result) {
        await finish(result.job, result.outcome, result.at);
        return;
      }
      if (queued) {
        await requeue(queued);
        await publish();
      } else if (job.route === 'folder-only' && job.destination === 'directory' && job.folderWrite?.phase === 'before-close') {
        await finish(job, 'failed');
        return;
      } else if (await folderWriteIsEmpty(job)) {
        job.fallbackReason = 'write_failed';
        job.route = 'downloads-only';
        trace('save.fallback', { ...context(job), reason: job.fallbackReason });
        await requeue(job);
        await publish();
      }
      if (job.destination) await verify(job);
      else if (attemptIsDue(job.attemptedAt)) await deliver(job);
    } catch (error) {
      if (error instanceof Superseded) {
        pendingRequeues.delete(id);
        trace('save.superseded', context(job));
        await (await db()).delete('saves', id);
        return;
      }
      const result = results.get(id);
      if (!result) {
        trace('save.worker_failed', context(job), error);
        return;
      }
      trace('save.receipt_failed', context(job), error);
      await finish(result.job, result.outcome, result.at);
    }
  }

  function schedule(id: string): Promise<void> {
    const pending = active.get(id);
    if (pending) return pending;
    const work = process(id)
      .catch((error) => trace('save.worker_failed', { attemptId: id }, error))
      .finally(() => {
        active.delete(id);
        if (recheck.delete(id)) void schedule(id);
      });
    active.set(id, work);
    return work;
  }

  async function resume(downloadId?: number) {
    if (downloadId !== undefined) {
      // Signal active lookups before the asynchronous scan can race with finalization.
      for (const lookup of downloadLookups.values()) {
        if (lookup.downloadId === undefined || lookup.downloadId === downloadId) lookup.changed = true;
      }
    }
    for (const job of await (await db()).getAll('saves')) {
      if (downloadId !== undefined) {
        if (!job.downloadUrl || (job.downloadId !== undefined && job.downloadId !== downloadId)) continue;
        if (active.has(job.id)) recheck.add(job.id);
      }
      void schedule(job.id);
    }
  }

  return {
    change, schedule, resume,
    async idle() { while (active.size) await Promise.all(active.values()); },
    reset() {
      active.clear();
      results.clear();
      pendingRequeues.clear();
      recheck.clear();
      downloadLookups.clear();
    },
  };
}
