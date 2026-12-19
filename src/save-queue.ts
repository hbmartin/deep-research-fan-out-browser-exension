import { ADAPTERS } from './adapters';
import { buildArtifact } from './artifacts';
import { db, getCapture, getRun, newSave, putRun } from './db';
import { trace } from './diagnostics';
import { createPlatform } from './platform';
import {
  classifyDirectoryError, getReportDirectoryConfig, markReportDirectoryNeedsReconnect,
  markReportDirectoryWriteFailure, queryDirectoryPermission, writeUniqueMarkdown,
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

export function createSaveQueue(lock: Lock, publish: () => Promise<void>) {
  const active = new Map<string, Promise<void>>();
  // If IndexedDB temporarily rejects a receipt, only repeat the database mutation.
  const results = new Map<string, { job: SaveJob; outcome: Outcome; at: number }>();
  const recheck = new Set<string>();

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
    if (!job.downloadUrl) {
      trace('save.folder_unverified', context(job));
      await finish(job, 'uncertain');
      return;
    }
    const outcome = await createPlatform().downloadState(job.downloadUrl, job.downloadId)
      .catch((error) => {
        trace('save.check_failed', context(job), error);
        return 'uncertain' as const;
      });
    if (outcome === 'uncertain') trace('save.download_unverified', context(job));
    if (outcome === 'failed') trace('save.download_interrupted', context(job));
    if (outcome !== 'saving') await finish(job, outcome);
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
      await finish(job, 'failed');
      return;
    }
    const filename = capture ? `${job.provider}.md` : `FAILED-${job.provider}.md`;
    const config = await getReportDirectoryConfig().catch((error) => {
      job.fallbackReason = 'directory_unavailable';
      trace('save.fallback', context(job), error);
      return undefined;
    });
    let started = false;
    let startError = false;
    const authorize = async () => {
      try { await begin(job); }
      catch (error) { startError = true; throw error; }
      started = true;
    };
    if (config) {
      const markProblem = () => {
        const update = job.fallbackReason === 'write_failed'
          ? markReportDirectoryWriteFailure(config) : markReportDirectoryNeedsReconnect(config, true);
        void update.catch((error) => trace('save.check_failed', context(job), error));
      };
      if (await queryDirectoryPermission(config.handle) === 'granted') {
        try {
          const paths = await writeUniqueMarkdown(config.handle, run.reportFolder, filename, artifact, async (path) => {
            job.destination = 'directory';
            job.actualRelativePath = path;
            job.requestedRelativePath = `${run.reportFolder}/${filename}`;
            await authorize();
          });
          Object.assign(job, paths);
        } catch (error) {
          if (startError) throw error;
          trace('save.folder_failed', context(job), error);
          job.fallbackReason = classifyDirectoryError(error);
          if (started) {
            markProblem();
            await finish(job, 'uncertain');
            return;
          }
        }
        if (started) {
          if (await finish(job, 'saved')) {
            await markReportDirectoryNeedsReconnect(config, false).catch(() => undefined);
          }
          return;
        }
      } else job.fallbackReason = 'permission_required';
      trace('save.fallback', { ...context(job), reason: job.fallbackReason });
      markProblem();
    }
    job.destination = 'downloads';
    job.requestedRelativePath = `${run.downloadFolder}/${filename}`;
    try {
      job.downloadId = await createPlatform().downloadText(job.requestedRelativePath, artifact, async (url) => {
        job.downloadUrl = url;
        await authorize();
      });
    } catch (error) {
      if (startError) throw error;
      trace('save.download_failed', context(job), error);
      return finish(job, 'failed');
    }
    // The blob URL is already durable if the ID write or this worker fails.
    await (await db()).put('saves', job).catch((error) => trace('save.receipt_failed', context(job), error));
    await verify(job);
  }

  async function process(id: string) {
    const job = await (await db()).get('saves', id);
    if (!job) return;
    try {
      const result = results.get(id);
      if (result) await finish(result.job, result.outcome, result.at);
      else if (job.destination) await verify(job);
      else await deliver(job);
    } catch (error) {
      if (error instanceof Superseded) {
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
    reset() { active.clear(); results.clear(); recheck.clear(); },
  };
}
