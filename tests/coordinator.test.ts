// @vitest-environment node
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTERS } from '../src/adapters';
import { commitCaptureJob, queueFailure, acceptCaptureJob, CAPTURE_STORAGE_FAILURE_DETAIL, db, deleteJob, getCapture, getJob, getRun, MAX_CAPTURE_ATTEMPTS, newSave, nextCaptureJob, ORPHAN_JOB_RETENTION_MS, putCapture, putJob, putRun } from '../src/db';
import type { BrowserPlatform } from '../src/platform';
import type { Capture, CaptureJob, ProviderId, ProviderRun, ReportDirectoryConfig, Run, SaveJob } from '../src/types';

const platform = vi.hoisted(() => ({
  configurePanelAction: vi.fn(async () => undefined),
  openPanel: vi.fn(async () => undefined),
  readClipboard: vi.fn(async () => ''),
  writeClipboard: vi.fn(async (_text: string) => undefined),
  downloadState: vi.fn<BrowserPlatform['downloadState']>(),
  downloadText: vi.fn<(...args: unknown[]) => ReturnType<BrowserPlatform['downloadText']>>(),
  notify: vi.fn(async () => undefined),
  setBadge: vi.fn(async () => undefined),
  sendTabEvent: vi.fn<(_tabId: number, _event: unknown, _allFrames?: boolean) => Promise<unknown>>(async () => undefined),
}));
const tabsGet = vi.hoisted(() => vi.fn<(_tabId: number) => Promise<Browser.tabs.Tab>>());
const reportStorage = vi.hoisted(() => ({
  config: undefined as ReportDirectoryConfig | undefined,
  permission: 'granted' as PermissionState,
  writeUniqueMarkdown: vi.fn(async (_handle: FileSystemDirectoryHandle, folder: string, filename: string, _artifact: string) => ({
    requestedRelativePath: `${folder}/${filename}`,
    actualRelativePath: `${folder}/${filename}`,
  })),
  closeMarkdown: vi.fn<() => Promise<void>>(),
  isReportFileEmpty: vi.fn(async (_root: FileSystemDirectoryHandle, _path: string) => false),
  markNeedsReconnect: vi.fn(async () => undefined),
  markWriteFailure: vi.fn(async () => undefined),
}));

vi.mock('../src/platform', () => ({
  createPlatform: () => ({
    ...platform,
    downloadText: async (path: string, text: string, beforeStart: (url: string) => Promise<void>) => {
      await beforeStart('blob:test/' + crypto.randomUUID());
      return platform.downloadText(path, text);
    },
  }),
  handleOffscreenResponse: () => false,
  sendTabEvent: platform.sendTabEvent,
}));

vi.mock('../src/report-storage', async (importOriginal) => ({
  UnverifiedWriteError: (await importOriginal<typeof import('../src/report-storage')>()).UnverifiedWriteError,
  classifyDirectoryError: () => 'write_failed',
  getReportDirectoryConfig: async () => reportStorage.config,
  isReportFileEmpty: reportStorage.isReportFileEmpty,
  markReportDirectoryNeedsReconnect: reportStorage.markNeedsReconnect,
  markReportDirectoryWriteFailure: reportStorage.markWriteFailure,
  queryDirectoryPermission: async () => reportStorage.permission,
  writeUniqueMarkdown: async (handle: FileSystemDirectoryHandle, folder: string, filename: string, artifact: string,
    beforeCreate: (path: string) => Promise<void>, beforeClose: () => Promise<void>) => {
    if (reportStorage.permission === 'granted') await beforeCreate(folder + '/' + filename);
    const paths = await reportStorage.writeUniqueMarkdown(handle, folder, filename, artifact);
    await beforeClose();
    await reportStorage.closeMarkdown();
    return paths;
  },
}));

import { coordinatorTestHooks } from '../src/coordinator';
import { grokExpertQuery } from '../src/launch-trace';
import { UnverifiedWriteError } from '../src/report-storage';

async function saveAgain(runId: string, provider: ProviderId) {
  await coordinatorTestHooks.saves.change(runId, provider, 'save');
  await coordinatorTestHooks.saves.idle();
}

function folderConfig(selectionId = 'reports'): ReportDirectoryConfig {
  return { handle: {} as FileSystemDirectoryHandle, displayName: 'Reports', configuredAt: 1, selectionId, needsReconnect: false };
}

function provider(id: ProviderId, tabId: number, status: ProviderRun['status']): ProviderRun {
  return { provider: id, tabId, status, submittedQuery: 'query', appendString: '', attempts: 0, degraded: false, adapterVersion: 'test' };
}

function run(providerRuns: Run['providerRuns'], status: Run['status'] = 'active'): Run {
  const id = crypto.randomUUID();
  const reportFolder = `query-${id.replaceAll('-', '').slice(0, 8)}`;
  return { recordVersion: 2, id, browserSessionId: 'current-session', query: 'query', createdAt: Date.now(), windowId: 1, providerRuns, status, slug: 'query', reportFolder, downloadFolder: `deep-research/${reportFolder}` };
}

async function storedSave(overrides: Partial<SaveJob>) {
  const item = provider('grok', 659, 'failed');
  const stored = run({ grok: item });
  const job = { ...newSave(stored, item), ...overrides };
  if (job.destination) {
    job.actualRelativePath = `${stored.reportFolder}/FAILED-grok.md`;
    item.delivery = { attemptId: job.id, state: 'saving', destination: job.destination, path: job.actualRelativePath };
  }
  await putRun(stored, [job]);
  return { job, currentProvider: async () => (await getRun(stored.id))?.providerRuns.grok };
}

async function restartSaves() {
  coordinatorTestHooks.resetBrowserSession();
  await coordinatorTestHooks.saves.resume();
  await coordinatorTestHooks.saves.idle();
}

async function putLegacyJob(job: CaptureJob): Promise<void> {
  await getJob('__initialize__');
  const database = await openDB('deep-research-fan-out', 4);
  try { await database.put('jobs', job); }
  finally { database.close(); }
}

async function getRawJob(id: string): Promise<unknown> {
  const database = await openDB('deep-research-fan-out', 4);
  try { return await database.get('jobs', id); }
  finally { database.close(); }
}

function contentSender(tabId = 1, url = 'https://chatgpt.com/'): Browser.runtime.MessageSender {
  return { tab: { id: tabId, url } as Browser.tabs.Tab, url };
}

/** A Gemini job whose redirect citation makes report preparation wait on `fetch`. */
function geminiCitationJob(stored: Run, tabId: number, createdAt = Date.now()): CaptureJob {
  return {
    id: `${stored.id}:gemini`, runId: stored.id, provider: 'gemini', tabId,
    state: 'queued', createdAt, attempts: 0, tabUnavailable: true,
    domMarkdown: `A verified report from tab ${tabId} waits for its citation redirects.`,
    domCitations: [{
      url: `https://vertexaisearch.cloud.google.com/grounding-api-redirect/${stored.id}`,
      contextBefore: 'citation', contextAfter: 'redirects', domOrder: 0,
    }],
  };
}

beforeEach(() => {
  let downloadId = 100;
  platform.downloadText.mockReset().mockImplementation(async () => ({ id: downloadId++ }));
  platform.downloadState.mockReset().mockResolvedValue('saved');
  platform.readClipboard.mockReset().mockResolvedValue('');
  platform.writeClipboard.mockReset().mockResolvedValue(undefined);
  platform.notify.mockReset().mockResolvedValue(undefined);
  platform.setBadge.mockClear();
  platform.sendTabEvent.mockReset().mockImplementation(async (_tabId, event) => (
    ['content:ping', 'content:start'].includes((event as { type: string }).type) ? { ok: true } : undefined));
  tabsGet.mockReset();
  reportStorage.config = undefined;
  reportStorage.permission = 'granted';
  reportStorage.writeUniqueMarkdown.mockReset().mockImplementation(async (_handle, folder, filename, _artifact) => ({
    requestedRelativePath: `${folder}/${filename}`,
    actualRelativePath: `${folder}/${filename}`,
  }));
  reportStorage.isReportFileEmpty.mockReset().mockResolvedValue(false);
  reportStorage.closeMarkdown.mockReset().mockResolvedValue(undefined);
  reportStorage.markNeedsReconnect.mockReset().mockResolvedValue(undefined);
  reportStorage.markWriteFailure.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('browser', {
    runtime: { sendMessage: vi.fn(async () => undefined), getURL: vi.fn((path: string) => path) },
    storage: {
      sync: { get: vi.fn(async () => ({})) },
      session: {
        get: vi.fn(async () => ({ 'coordinator.browser-session.v1': 'current-session' })),
        set: vi.fn(async () => undefined),
      },
    },
    tabs: { update: vi.fn(async () => undefined), get: tabsGet, query: vi.fn(async () => []) },
    tabGroups: { update: vi.fn(async () => undefined) },
    contextMenus: {
      remove: vi.fn(async () => undefined),
      create: vi.fn(),
    },
  });
  coordinatorTestHooks.resetBrowserSession();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('coordinator run guards', () => {
  it('rejects End provider for a finished provider without touching its job or tab', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 3001, 'complete') }, 'complete');
    const id = `${stored.id}:chatgpt`;
    const job: CaptureJob = {
      id, runId: stored.id, provider: 'chatgpt', tabId: 3001, state: 'queued',
      createdAt: Date.now(), attempts: 0, domMarkdown: 'A retained report.', domCitations: [],
    };
    try {
      await putRun(stored);
      await putJob(job);
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:end', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toMatchObject({ ok: false, code: 'provider_terminal' });
      expect(await getJob(id)).toEqual(job);
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
      expect(platform.sendTabEvent).not.toHaveBeenCalled();
    } finally { await deleteJob(id); }
  });

  it('ends active providers in a mixed run and stops scripts for every provider', async () => {
    const stored = run({
      chatgpt: provider('chatgpt', 3002, 'complete'),
      claude: provider('claude', 3003, 'researching'),
    });
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {}))
      .resolves.toMatchObject({ ok: true });
    expect((await getRun(stored.id))?.providerRuns).toMatchObject({
      chatgpt: { status: 'complete' }, claude: { status: 'abandoned' },
    });
    expect(platform.sendTabEvent).toHaveBeenCalledWith(3003, { type: 'content:stop', runId: stored.id });
    expect(platform.sendTabEvent).toHaveBeenCalledWith(3002, { type: 'content:stop', runId: stored.id });
  });

  it('copies a stored capture after its provider was interrupted', async () => {
    const chatgpt = provider('chatgpt', 3004, 'interrupted');
    const stored = run({ chatgpt }, 'complete');
    const id = `${stored.id}:chatgpt`;
    chatgpt.captureId = id;
    await putRun(stored);
    await putCapture(id, {
      rawMarkdown: 'The retained interrupted report.', normalizedMarkdown: 'The retained interrupted report.',
      citations: [], captureMethod: 'dom_only', unplacedCitationCount: 0,
      capturedAt: Date.now(), urlsResolved: 0, urlsUnresolved: 0,
    });
    await expect(coordinatorTestHooks.handleRequest({
      type: 'provider:copy', runId: stored.id, provider: 'chatgpt',
    }, {})).resolves.toMatchObject({ ok: true });
    expect(platform.writeClipboard).toHaveBeenCalledWith(expect.stringContaining('The retained interrupted report.'));
  });

  it('serializes capture acceptance for the same capture ID', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const order: string[] = [];
    const first = coordinatorTestHooks.serializeCapture('same:capture', async () => {
      order.push('first:start');
      await firstGate;
      order.push('first:end');
    });
    await vi.waitFor(() => expect(order).toEqual(['first:start']));
    const second = coordinatorTestHooks.serializeCapture('same:capture', async () => { order.push('second'); });
    await Promise.resolve();
    expect(order).toEqual(['first:start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });

  it('serializes independent mutations without losing either provider update', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 1, 'capturing'), claude: provider('claude', 2, 'researching') });
    await putRun(stored);
    await Promise.all([
      coordinatorTestHooks.mutateStoredRun(stored.id, (current) => { current.providerRuns.chatgpt!.captureId = `${stored.id}:chatgpt`; }),
      coordinatorTestHooks.mutateStoredRun(stored.id, (current) => { current.providerRuns.claude!.statusDetail = 'still researching'; }),
    ]);
    const updated = await getRun(stored.id);
    expect(updated?.providerRuns.chatgpt?.captureId).toBe(`${stored.id}:chatgpt`);
    expect(updated?.providerRuns.claude?.statusDetail).toBe('still researching');
  });

  it('announces research once without backfilling files when finalization is called concurrently', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 3, 'complete'), claude: provider('claude', 4, 'failed') });
    await putRun(stored);
    await Promise.all([
      coordinatorTestHooks.maybeFinalize(stored.id),
      coordinatorTestHooks.maybeFinalize(stored.id),
    ]);
    expect(platform.downloadText).not.toHaveBeenCalled();
    expect(platform.notify).toHaveBeenCalledTimes(1);
    const updated = await getRun(stored.id);
    expect(updated?.status).toBe('complete');
    expect(updated?.completedAt).toBeTypeOf('number');
  });

  it('resumes finalization without redownloading providers already persisted', async () => {
    const chatgpt = provider('chatgpt', 5, 'complete');
    const stored = run({ chatgpt, claude: provider('claude', 6, 'complete') }, 'finalizing');
    chatgpt.saveReceipt = {
      destination: 'downloads', requestedRelativePath: `${stored.downloadFolder}/chatgpt.md`,
      savedAt: 123, downloadId: 99,
    };
    await putRun(stored);
    await coordinatorTestHooks.maybeFinalize(stored.id);
    expect(platform.downloadText).not.toHaveBeenCalled();
    expect(await getRun(stored.id)).toMatchObject({ status: 'complete' });
  });

  it.each(['finalizing', 'complete'] as const)('reconciles a terminal run left %s without completedAt after worker restart', async (status) => {
    const stored = run({ chatgpt: provider('chatgpt', 60, 'complete'), claude: provider('claude', 61, 'failed') }, status);
    await putRun(stored);

    await coordinatorTestHooks.reconcileRuns();
    expect(await getRun(stored.id)).toMatchObject({ status: 'complete', completedAt: expect.any(Number) });
    const ownWrites = () => platform.downloadText.mock.calls.filter(([path]) => String(path).startsWith(`${stored.downloadFolder}/`));
    expect(ownWrites()).toHaveLength(0);
    await coordinatorTestHooks.reconcileRuns();
    expect(ownWrites()).toHaveLength(0);
  });

  it('finalizes simultaneous provider completions only once', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 65, 'researching'), claude: provider('claude', 66, 'researching') });
    await putRun(stored);
    await Promise.all([
      coordinatorTestHooks.handleRequest({ type: 'content:state', runId: stored.id, provider: 'chatgpt', status: 'failed' }, contentSender(65)),
      coordinatorTestHooks.handleRequest({ type: 'content:state', runId: stored.id, provider: 'claude', status: 'failed' },
        { tab: { id: 66, url: 'https://claude.ai/new' } as Browser.tabs.Tab, url: 'https://claude.ai/new' }),
    ]);
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.completedAt).toBeTypeOf('number');
    expect(platform.downloadText).toHaveBeenCalledTimes(2);
  });

  it('saves a terminal provider immediately with a FAILED filename when no capture exists', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 61, 'researching') });
    await putRun(stored);

    const response = await coordinatorTestHooks.handleRequest({
      type: 'content:state', runId: stored.id, provider: 'chatgpt', status: 'failed', detail: 'Provider failed.',
    }, contentSender(61));

    expect(response.ok).toBe(true);
    await coordinatorTestHooks.saves.idle();
    expect(platform.downloadText).toHaveBeenCalledTimes(1);
    expect(platform.downloadText.mock.calls[0]?.[0]).toBe(`${stored.downloadFolder}/FAILED-chatgpt.md`);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.saveReceipt).toMatchObject({ destination: 'downloads' });
  });

  it('writes to a persistently granted directory without invoking Downloads', async () => {
    reportStorage.config = folderConfig();
    const stored = run({ claude: provider('claude', 62, 'failed') });
    await putRun(stored);

    await saveAgain(stored.id, 'claude');

    expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledWith(
      reportStorage.config.handle, stored.reportFolder, 'FAILED-claude.md', expect.stringContaining('# Claude report unavailable'),
    );
    expect(platform.downloadText).not.toHaveBeenCalled();
    expect((await getRun(stored.id))?.providerRuns.claude?.saveReceipt).toMatchObject({
      destination: 'directory', actualRelativePath: `${stored.reportFolder}/FAILED-claude.md`,
    });
  });

  it('does not fall back or request reconnect when receipt persistence fails after a directory write', async () => {
    reportStorage.config = folderConfig();
    const stored = run({ chatgpt: provider('chatgpt', 621, 'failed') });
    await putRun(stored);
    reportStorage.closeMarkdown.mockImplementationOnce(async () => {
      const raw = await openDB('deep-research-fan-out', 4);
      await raw.delete('runs', stored.id);
      raw.close();
    });

    await saveAgain(stored.id, 'chatgpt');
    expect(await getRun(stored.id)).toBeUndefined();

    expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1);
    expect(platform.downloadText).not.toHaveBeenCalled();
    expect(reportStorage.markNeedsReconnect).not.toHaveBeenCalled();
    expect(reportStorage.markWriteFailure).not.toHaveBeenCalled();
  });

  it('falls back immediately when directory permission is no longer granted', async () => {
    reportStorage.config = folderConfig();
    reportStorage.permission = 'prompt';
    const stored = run({ gemini: provider('gemini', 63, 'failed') });
    await putRun(stored);

    await saveAgain(stored.id, 'gemini');

    expect(reportStorage.writeUniqueMarkdown).not.toHaveBeenCalled();
    expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/FAILED-gemini.md`, expect.any(String));
    expect(reportStorage.markNeedsReconnect).toHaveBeenCalledWith(reportStorage.config, true);
    expect(reportStorage.markWriteFailure).not.toHaveBeenCalled();
    expect((await getRun(stored.id))?.providerRuns.gemini?.saveReceipt).toMatchObject({
      destination: 'downloads', fallbackReason: 'permission_required',
    });
  });

  it('saves to Downloads when the connected folder rejects the write before anything is saved', async () => {
    reportStorage.config = folderConfig();
    reportStorage.writeUniqueMarkdown.mockRejectedValue(new Error('disk full'));
    const stored = run({ grok: provider('grok', 643, 'failed') });
    await putRun(stored);
    const database = await openDB('deep-research-fan-out', 4);
    let recorded: unknown;
    platform.downloadText.mockImplementationOnce(async () => {
      recorded = (await database.getAll('saves')).find((job) => job.runId === stored.id);
      return { id: 12 };
    });

    await saveAgain(stored.id, 'grok');
    database.close();

    const path = `${stored.downloadFolder}/FAILED-grok.md`;
    expect(platform.downloadText).toHaveBeenCalledExactlyOnceWith(path, expect.any(String));
    // A restart here must check the download, not report the abandoned folder write.
    expect(recorded).toMatchObject({ destination: 'downloads', requestedRelativePath: path, downloadUrl: expect.any(String) });
    expect(recorded).not.toHaveProperty('actualRelativePath', expect.any(String));
    const saved = (await getRun(stored.id))?.providerRuns.grok;
    expect(saved?.delivery).toMatchObject({ state: 'saved', destination: 'downloads', path });
    expect(saved?.saveReceipt).toMatchObject({ destination: 'downloads', fallbackReason: 'write_failed', downloadId: 12 });
    expect(saved?.saveReceipt?.actualRelativePath).toBeUndefined();
    expect(reportStorage.markWriteFailure).toHaveBeenCalledWith(reportStorage.config);
    expect(platform.notify).not.toHaveBeenCalled();
  });

  it.each(['requeue', 'download authorization'] as const)(
    'continues to Downloads when IndexedDB temporarily rejects %s after a known folder failure', async (stage) => {
      reportStorage.config = folderConfig();
      reportStorage.writeUniqueMarkdown.mockRejectedValueOnce(new Error('disk full'));
      const stored = run({ grok: provider('grok', 654, 'failed') });
      await putRun(stored);
      const currentProvider = async () => (await getRun(stored.id))?.providerRuns.grok;
      const original = IDBObjectStore.prototype.put;
      const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        const destination = stage === 'requeue' ? undefined : 'downloads';
        if (this.name === 'saves' && value.runId === stored.id
          && value.fallbackReason === 'write_failed' && value.destination === destination) {
          throw new DOMException('temporary quota failure', 'QuotaExceededError');
        }
        return original.call(this, value, key);
      });
      try {
        await saveAgain(stored.id, 'grok');
        expect(platform.downloadText).not.toHaveBeenCalled();
        expect((await currentProvider())?.delivery?.state).toBe(stage === 'requeue' ? 'saving' : 'queued');
      } finally { fault.mockRestore(); }

      // Once the queue update has committed, a restart still goes straight to Downloads.
      if (stage === 'download authorization') coordinatorTestHooks.resetBrowserSession();
      await coordinatorTestHooks.saves.resume();
      await coordinatorTestHooks.saves.idle();
      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1);
      expect(platform.downloadText).toHaveBeenCalledExactlyOnceWith(`${stored.downloadFolder}/FAILED-grok.md`, expect.any(String));
      expect((await currentProvider())?.saveReceipt).toMatchObject({ destination: 'downloads', fallbackReason: 'write_failed' });
      expect(platform.notify).not.toHaveBeenCalled();
    },
  );

  it('tries the connected folder again after both destinations fail once', async () => {
    reportStorage.config = folderConfig();
    reportStorage.writeUniqueMarkdown.mockRejectedValueOnce(new Error('drive disconnected'));
    platform.downloadText.mockResolvedValueOnce({ error: new Error('downloads unavailable') });
    const stored = run({ grok: provider('grok', 655, 'failed') });
    await putRun(stored);
    const currentProvider = async () => (await getRun(stored.id))?.providerRuns.grok;

    await saveAgain(stored.id, 'grok');
    expect((await currentProvider())?.delivery?.state).toBe('queued');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    try {
      await coordinatorTestHooks.saves.resume();
      await coordinatorTestHooks.saves.idle();
    } finally { clock.mockRestore(); }

    expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(2);
    expect(platform.downloadText).toHaveBeenCalledTimes(1);
    const saved = await currentProvider();
    expect(saved?.delivery).toMatchObject({ state: 'saved', destination: 'directory' });
    expect(saved?.saveReceipt).toMatchObject({ destination: 'directory' });
    expect(saved?.saveReceipt?.fallbackReason).toBeUndefined();
    expect(reportStorage.markNeedsReconnect).toHaveBeenCalledWith(reportStorage.config, false);
    expect(platform.notify).not.toHaveBeenCalled();
  });

  describe('when the queue update after a failed folder write is rejected', () => {
    async function failFolderWrite(tabId: number, rejections: number) {
      reportStorage.config = folderConfig();
      reportStorage.writeUniqueMarkdown.mockRejectedValueOnce(new Error('disk full'));
      const stored = run({ grok: provider('grok', tabId, 'failed') });
      await putRun(stored);
      let remaining = rejections;
      const original = IDBObjectStore.prototype.put;
      const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (this.name === 'saves' && value.runId === stored.id && value.fallbackReason === 'write_failed'
          && value.destination === undefined && remaining-- > 0) {
          throw new DOMException('temporary quota failure', 'QuotaExceededError');
        }
        return original.call(this, value, key);
      });
      try { await saveAgain(stored.id, 'grok'); }
      finally { fault.mockRestore(); }
      return { stored, currentProvider: async () => (await getRun(stored.id))?.providerRuns.grok };
    }

    it('repeats the update at once and finishes in Downloads without a sweep', async () => {
      const { currentProvider } = await failFolderWrite(656, 1);
      expect((await currentProvider())?.saveReceipt).toMatchObject({ destination: 'downloads', fallbackReason: 'write_failed' });
      expect(platform.downloadText).toHaveBeenCalledTimes(1);
      expect(platform.notify).not.toHaveBeenCalled();
    });

    it('sends the report to Downloads after a restart finds the file empty', async () => {
      const { stored, currentProvider } = await failFolderWrite(657, Infinity);
      expect((await currentProvider())?.delivery).toMatchObject({ state: 'saving', destination: 'directory' });
      expect(platform.downloadText).not.toHaveBeenCalled();
      reportStorage.isReportFileEmpty.mockResolvedValue(true);

      await restartSaves();
      expect(reportStorage.isReportFileEmpty).toHaveBeenCalledExactlyOnceWith(
        reportStorage.config!.handle, `${stored.reportFolder}/FAILED-grok.md`,
      );
      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1);
      expect(platform.downloadText).toHaveBeenCalledExactlyOnceWith(`${stored.downloadFolder}/FAILED-grok.md`, expect.any(String));
      const saved = await currentProvider();
      expect(saved?.delivery?.state).toBe('saved');
      expect(saved?.saveReceipt).toMatchObject({ destination: 'downloads', fallbackReason: 'write_failed' });
      expect(platform.notify).not.toHaveBeenCalled();
    });

    it('asks for a check after a restart if the file might hold the report', async () => {
      const { stored, currentProvider } = await failFolderWrite(658, Infinity);
      await restartSaves();
      expect((await currentProvider())?.delivery).toMatchObject({
        state: 'uncertain', destination: 'directory', path: `${stored.reportFolder}/FAILED-grok.md`,
      });
      expect(platform.downloadText).not.toHaveBeenCalled();
      expect(platform.notify).toHaveBeenCalledTimes(1);
    });

    it('keeps the save uncertain if the user selects a different folder', async () => {
      const { currentProvider } = await failFolderWrite(658, Infinity);
      reportStorage.config = folderConfig('replacement');
      reportStorage.isReportFileEmpty.mockResolvedValue(true);

      await restartSaves();

      expect((await currentProvider())?.delivery).toMatchObject({ state: 'uncertain', destination: 'directory' });
      expect(reportStorage.isReportFileEmpty).not.toHaveBeenCalled();
      expect(platform.downloadText).not.toHaveBeenCalled();
    });
  });

  it.each([
    { state: 'close may be pending', folderWrite: { selectionId: 'reports', phase: 'closing' } as const },
    { state: 'write stage is unknown', folderWrite: undefined },
  ])('leaves an interrupted write uncertain when $state', async ({ folderWrite }) => {
    reportStorage.config = folderConfig();
    reportStorage.isReportFileEmpty.mockResolvedValue(true);
    const { currentProvider } = await storedSave({ destination: 'directory', folderWrite });

    await restartSaves();

    expect((await currentProvider())?.delivery).toMatchObject({ state: 'uncertain', destination: 'directory' });
    expect(reportStorage.isReportFileEmpty).not.toHaveBeenCalled();
    expect(platform.downloadText).not.toHaveBeenCalled();
  });

  describe('when the close marker cannot be saved', () => {
    /** Rejects the marker, and the queue update that follows a rejected marker if asked. */
    async function rejectCloseMarker(runId: string, rejections: number, action: () => Promise<void>, rejectRequeue = false) {
      let remaining = rejections;
      const original = IDBObjectStore.prototype.put;
      const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (this.name === 'saves' && value.runId === runId
          && ((value.folderWrite?.phase === 'closing' && remaining-- > 0) || (rejectRequeue && value.attempts))) {
          throw new DOMException('temporary quota failure', 'QuotaExceededError');
        }
        return original.call(this, value, key);
      });
      try { await action(); }
      finally { fault.mockRestore(); }
    }

    async function saveWithoutMarker(rejections: number, rejectRequeue = false) {
      reportStorage.config = folderConfig();
      const stored = run({ grok: provider('grok', 659, 'failed') });
      await putRun(stored);
      await rejectCloseMarker(stored.id, rejections, () => saveAgain(stored.id, 'grok'), rejectRequeue);
      const currentProvider = async () => (await getRun(stored.id))?.providerRuns.grok;
      return { stored, currentProvider, id: (await currentProvider())!.delivery!.attemptId };
    }

    async function sweepLater(sweep: () => Promise<void>) {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      try { await sweep(); }
      finally { clock.mockRestore(); }
    }

    async function resumeSaves() {
      await coordinatorTestHooks.saves.resume();
      await coordinatorTestHooks.saves.idle();
    }

    it('repeats the marker at once and closes the same file', async () => {
      const { currentProvider } = await saveWithoutMarker(1);

      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1);
      expect(reportStorage.closeMarkdown).toHaveBeenCalledTimes(1);
      expect((await currentProvider())?.saveReceipt).toMatchObject({ destination: 'directory' });
      expect(platform.downloadText).not.toHaveBeenCalled();
    });

    it.each([
      { next: 'the next sweep', sweep: resumeSaves },
      { next: 'a restart', sweep: restartSaves },
    ])('leaves the file unclosed and returns to the folder after $next', async ({ sweep }) => {
      const { id, currentProvider } = await saveWithoutMarker(Infinity);

      expect(reportStorage.closeMarkdown).not.toHaveBeenCalled();
      expect(reportStorage.markWriteFailure).not.toHaveBeenCalled();
      expect((await currentProvider())?.delivery).toEqual({ attemptId: id, state: 'queued' });
      const queued = await (await db()).get('saves', id);
      expect(queued).toMatchObject({ attempts: 1 });
      expect(queued?.folderWrite).toBeUndefined();
      expect(queued?.fallbackReason).toBeUndefined();

      // The abandoned file is empty, which must not be mistaken for a folder failure.
      reportStorage.isReportFileEmpty.mockResolvedValue(true);
      await sweepLater(sweep);

      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(2);
      const saved = await currentProvider();
      expect(saved?.delivery).toMatchObject({ state: 'saved', destination: 'directory' });
      expect(saved?.saveReceipt?.fallbackReason).toBeUndefined();
      expect(platform.downloadText).not.toHaveBeenCalled();
      expect(platform.notify).not.toHaveBeenCalled();
    });

    it('returns to the folder if the queue update is rejected too', async () => {
      const { currentProvider } = await saveWithoutMarker(Infinity, true);
      expect((await currentProvider())?.delivery).toMatchObject({ state: 'saving', destination: 'directory' });

      reportStorage.isReportFileEmpty.mockResolvedValue(true);
      await sweepLater(resumeSaves);

      expect((await currentProvider())?.saveReceipt).toMatchObject({ destination: 'directory' });
      expect(platform.downloadText).not.toHaveBeenCalled();
    });

    it('reports a failure after three attempts', async () => {
      const { stored, id, currentProvider } = await saveWithoutMarker(Infinity);
      const now = Date.now();
      for (const minutes of [1, 2]) {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + minutes * 60_000);
        try { await rejectCloseMarker(stored.id, Infinity, resumeSaves); }
        finally { clock.mockRestore(); }
      }

      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(3);
      expect(reportStorage.closeMarkdown).not.toHaveBeenCalled();
      expect((await currentProvider())?.delivery?.state).toBe('failed');
      expect(await (await db()).get('saves', id)).toBeUndefined();
      expect(platform.notify).toHaveBeenCalledTimes(1);
    });

    it.each([
      { rejections: 1, state: 'saved' },
      { rejections: Infinity, state: 'failed' },
    ])('ends a folder-only attempt as $state after $rejections rejections', async ({ rejections, state }) => {
      reportStorage.config = folderConfig();
      const { job, currentProvider } = await storedSave({ route: 'folder-only', attempts: 2 });

      await rejectCloseMarker(job.runId, rejections, restartSaves);

      expect((await currentProvider())?.delivery).toMatchObject({ state, destination: 'directory' });
      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1);
      expect(platform.downloadText).not.toHaveBeenCalled();
    });
  });

  describe('the final attempt of a queued Downloads fallback', () => {
    const legacy = { attempts: 2, fallbackReason: 'write_failed' } as const;

    it('records one folder-only attempt when Downloads cannot start for a legacy job', async () => {
      reportStorage.config = folderConfig();
      platform.downloadText.mockResolvedValueOnce({ error: new Error('Downloads unavailable') });
      const { job, currentProvider } = await storedSave(legacy);
      reportStorage.closeMarkdown.mockImplementationOnce(async () => {
        const active = await (await db()).get('saves', job.id);
        expect(active).toMatchObject({ destination: 'directory', route: 'folder-only', folderWrite: { phase: 'closing' } });
        expect(active?.downloadUrl).toBeUndefined();
      });

      await restartSaves();

      expect(platform.downloadText).toHaveBeenCalledTimes(1);
      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1);
      expect((await currentProvider())?.saveReceipt).toMatchObject({ destination: 'directory' });
    });

    it('does not add a folder attempt for a new handoff', async () => {
      reportStorage.config = folderConfig();
      platform.downloadText.mockResolvedValueOnce({ error: new Error('Downloads unavailable') });
      const { currentProvider } = await storedSave({ ...legacy, route: 'downloads-only' });

      await restartSaves();

      expect((await currentProvider())?.delivery).toMatchObject({ state: 'failed', destination: 'downloads' });
      expect(reportStorage.writeUniqueMarkdown).not.toHaveBeenCalled();
    });

    it('verifies an accepted download even if the history item is missing', async () => {
      reportStorage.config = folderConfig();
      platform.downloadState.mockResolvedValue('missing');
      const { job, currentProvider } = await storedSave(legacy);

      await restartSaves();

      expect((await currentProvider())?.delivery).toMatchObject({ state: 'saving', destination: 'downloads' });
      expect(await (await db()).get('saves', job.id)).toMatchObject({ downloadId: 100, lookupAttempts: 1 });
      expect(reportStorage.writeUniqueMarkdown).not.toHaveBeenCalled();
      await (await db()).delete('saves', job.id);
    });

    it('does not start a folder write if the download could not be authorized', async () => {
      reportStorage.config = folderConfig();
      const { job, currentProvider } = await storedSave(legacy);
      const original = IDBObjectStore.prototype.put;
      const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (this.name === 'saves' && value.id === job.id && value.destination === 'downloads') {
          throw new DOMException('temporary quota failure', 'QuotaExceededError');
        }
        return original.call(this, value, key);
      });
      try { await restartSaves(); }
      finally { fault.mockRestore(); }

      expect((await currentProvider())?.delivery?.state).toBe('queued');
      expect(reportStorage.writeUniqueMarkdown).not.toHaveBeenCalled();
      expect(platform.downloadText).not.toHaveBeenCalled();
      await (await db()).delete('saves', job.id);
    });

    it.each([
      { phase: 'queued', state: 'saved', writes: 1 },
      { phase: 'before-close', state: 'failed', writes: 0 },
      { phase: 'closing', state: 'uncertain', writes: 0 },
    ] as const)('resumes a folder-only attempt from $phase without Downloads', async ({ phase, state, writes }) => {
      reportStorage.config = folderConfig();
      reportStorage.isReportFileEmpty.mockResolvedValue(true);
      const { currentProvider } = await storedSave({ route: 'folder-only', ...(phase === 'queued' ? {} : {
        destination: 'directory', folderWrite: { selectionId: 'reports', phase },
      }) });

      await restartSaves();
      await restartSaves();

      expect((await currentProvider())?.delivery?.state).toBe(state);
      expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(writes);
      expect(platform.downloadText).not.toHaveBeenCalled();
    });

    it('finishes a folder-only attempt if the directory is unavailable', async () => {
      const { currentProvider } = await storedSave({ route: 'folder-only' });

      await restartSaves();

      expect((await currentProvider())?.delivery?.state).toBe('failed');
      expect(platform.downloadText).not.toHaveBeenCalled();
    });
  });

  it('does not start a second copy when the directory write may already have finished', async () => {
    reportStorage.config = folderConfig();
    reportStorage.writeUniqueMarkdown.mockRejectedValueOnce(new UnverifiedWriteError(new Error('disk full')));
    platform.downloadText.mockResolvedValueOnce({ error: new Error('downloads unavailable') });
    const stored = run({ grok: provider('grok', 64, 'failed') });
    await putRun(stored);

    await saveAgain(stored.id, 'grok');
    expect((await getRun(stored.id))?.providerRuns.grok?.delivery?.state).toBe('uncertain');
    expect(platform.downloadText).not.toHaveBeenCalled();
    expect((await getRun(stored.id))?.providerRuns.grok?.saveReceipt).toBeUndefined();
    expect(reportStorage.markNeedsReconnect).not.toHaveBeenCalledWith(reportStorage.config, true);
    expect(reportStorage.markWriteFailure).toHaveBeenCalledWith(reportStorage.config);
  });

  it('counts available reports independently of file delivery in the research summary', async () => {
    reportStorage.config = folderConfig();
    reportStorage.writeUniqueMarkdown.mockRejectedValue(new Error('disk full'));
    platform.downloadText.mockResolvedValue({ error: new Error('downloads unavailable') });
    const stored = run({ grok: provider('grok', 641, 'failed') });
    await putRun(stored);

    await coordinatorTestHooks.maybeFinalize(stored.id);

    expect(await getRun(stored.id)).toMatchObject({ status: 'complete', providerRuns: { grok: { status: 'failed' } } });
    expect((await getRun(stored.id))?.providerRuns.grok?.saveReceipt).toBeUndefined();
    expect(platform.notify).toHaveBeenCalledWith(
      `run:${stored.id}`, 'Research complete', expect.stringContaining('0 of 1 reports ready'),
    );
  });

  it('uses a reconnected directory only for an explicit Save again after fallback', async () => {
    const chatgpt = provider('chatgpt', 642, 'failed');
    const stored = run({ chatgpt });
    chatgpt.saveReceipt = {
      destination: 'downloads', requestedRelativePath: `${stored.downloadFolder}/FAILED-chatgpt.md`, savedAt: 1,
      fallbackReason: 'permission_required', downloadId: 8,
    };
    reportStorage.config = folderConfig();
    await putRun(stored);

    await coordinatorTestHooks.maybeFinalize(stored.id);
    expect(reportStorage.writeUniqueMarkdown).not.toHaveBeenCalled();
    await saveAgain(stored.id, 'chatgpt');
    expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.saveReceipt?.destination).toBe('directory');
  });

  it('keeps the failure artifact and saves a normal filename for a late capture', async () => {
    const chatgpt = provider('chatgpt', 65, 'failed');
    const stored = run({ chatgpt });
    await putRun(stored);
    await saveAgain(stored.id, 'chatgpt');
    const id = `${stored.id}:chatgpt`;
    await commitCaptureJob({ id, runId: stored.id, provider: 'chatgpt', capture: {
      rawMarkdown: 'Late report', normalizedMarkdown: 'Late report', citations: [], captureMethod: 'copy_only',
      unplacedCitationCount: 0, capturedAt: 1, urlsResolved: 0, urlsUnresolved: 0,
    } });

    await coordinatorTestHooks.completeProviderCapture(stored.id, 'chatgpt', id);

    expect(platform.downloadText.mock.calls.map((call) => call[0])).toEqual([
      `${stored.downloadFolder}/FAILED-chatgpt.md`,
      `${stored.downloadFolder}/chatgpt.md`,
    ]);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.saveReceipt?.requestedRelativePath).toBe(`${stored.downloadFolder}/chatgpt.md`);
  });

  it('assigns a new revision when capture content changes under the same key', async () => {
    const id = `revision:${crypto.randomUUID()}`;
    const capture: Capture = {
      rawMarkdown: 'First report', normalizedMarkdown: 'First report', citations: [], captureMethod: 'copy_only',
      unplacedCitationCount: 0, capturedAt: 1, urlsResolved: 0, urlsUnresolved: 0,
    };
    await putCapture(id, capture);
    const firstRevision = (await getCapture(id))!.revision;
    await putCapture(id, { ...capture, normalizedMarkdown: 'Revised report' });
    const secondRevision = (await getCapture(id))!.revision;

    expect(secondRevision).toBeTypeOf('string');
    expect(secondRevision).not.toBe(firstRevision);
  });

  it('leaves a superseded staged write uncommitted and saves the latest capture revision', async () => {
    reportStorage.config = folderConfig();
    const chatgpt = provider('chatgpt', 651, 'complete');
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    const firstCapture: Capture = {
      rawMarkdown: 'First report', normalizedMarkdown: 'First report', citations: [], captureMethod: 'copy_only' as const,
      unplacedCitationCount: 0, capturedAt: 1, urlsResolved: 0, urlsUnresolved: 0,
    };
    await putCapture(id, firstCapture);
    chatgpt.captureId = id;
    chatgpt.artifactRevision = firstCapture.revision;
    await putRun(stored);

    let releaseFirst!: () => void;
    const firstWriteBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let writeCount = 0;
    reportStorage.writeUniqueMarkdown.mockImplementation(async (_handle, folder, filename) => {
      writeCount += 1;
      if (writeCount === 1) await firstWriteBlocked;
      const suffix = writeCount === 1 ? filename : filename.replace('.md', ' (1).md');
      return { requestedRelativePath: `${folder}/${filename}`, actualRelativePath: `${folder}/${suffix}` };
    });

    const firstSave = saveAgain(stored.id, 'chatgpt');
    await vi.waitFor(() => expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(1));
    const revisedCapture: Capture = {
      rawMarkdown: 'Revised report', normalizedMarkdown: 'Revised report', citations: [], captureMethod: 'copy_only' as const,
      unplacedCitationCount: 0, capturedAt: 2, urlsResolved: 0, urlsUnresolved: 0,
    };
    const revised = await commitCaptureJob({ id, runId: stored.id, provider: 'chatgpt', capture: revisedCapture });
    if (revised.outcome !== 'committed') throw new Error('Capture missing');
    revisedCapture.revision = revised.capture.revision;
    const attachment = coordinatorTestHooks.completeProviderCapture(stored.id, 'chatgpt', id);
    await vi.waitFor(async () => expect((await getRun(stored.id))?.providerRuns.chatgpt?.artifactRevision)
      .toBe(revisedCapture.revision));
    releaseFirst();
    await Promise.all([firstSave, attachment]);

    expect(reportStorage.writeUniqueMarkdown).toHaveBeenCalledTimes(2);
    expect(reportStorage.writeUniqueMarkdown.mock.calls[0]?.[3]).toContain('First report');
    expect(reportStorage.writeUniqueMarkdown.mock.calls[1]?.[3]).toContain('Revised report');
    expect(reportStorage.closeMarkdown).toHaveBeenCalledTimes(1);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.saveReceipt).toMatchObject({
      artifactRevision: revisedCapture.revision,
      actualRelativePath: `${stored.reportFolder}/chatgpt (1).md`,
    });
  });

  it('interrupts only after three consecutive reconciliation failures and resets on success', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 7, 'researching') });
    await putRun(stored);
    await coordinatorTestHooks.recordReconcileCheck(stored.id, 'chatgpt', false);
    await coordinatorTestHooks.recordReconcileCheck(stored.id, 'chatgpt', false);
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'researching', reconcileFailureCount: 2 });
    await coordinatorTestHooks.recordReconcileCheck(stored.id, 'chatgpt', true);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.reconcileFailureCount).toBeUndefined();
    await coordinatorTestHooks.recordReconcileCheck(stored.id, 'chatgpt', false);
    await coordinatorTestHooks.recordReconcileCheck(stored.id, 'chatgpt', false);
    await coordinatorTestHooks.recordReconcileCheck(stored.id, 'chatgpt', false);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('interrupted');
  });

  it('does not count a provider authentication redirect as a reconciliation failure', async () => {
    const stored = run({ gemini: provider('gemini', 8, 'researching') });
    stored.providerRuns.gemini!.reconcileFailureCount = 2;
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 8, url: 'https://accounts.google.com/v3/signin' } as Browser.tabs.Tab);
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.gemini).toMatchObject({ status: 'manual_required' });
    expect((await getRun(stored.id))?.providerRuns.gemini?.reconcileFailureCount).toBeUndefined();
    expect(platform.sendTabEvent).not.toHaveBeenCalled();
  });

  it('restores pre-submission setup after a Gemini authentication redirect', async () => {
    const stored = run({ gemini: provider('gemini', 81, 'opening') });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 81, url: 'https://accounts.google.com/v3/signin' } as Browser.tabs.Tab);
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.gemini).toMatchObject({
      status: 'manual_required', detachedSetupStatus: 'opening', detachedAt: expect.any(Number),
    });

    tabsGet.mockResolvedValue({ id: 81, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab);
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.gemini).toMatchObject({
      status: 'opening', detachedSetupStatus: undefined, detachedAt: undefined,
    });
    expect(platform.sendTabEvent).toHaveBeenCalledWith(81, expect.objectContaining({
      type: 'content:start', status: 'opening', resumeOnly: false,
    }));
  });

  it('restores setup when returning content says hello and rejects unmarked setup resumption', async () => {
    const gemini = provider('gemini', 82, 'manual_required');
    gemini.detachedAt = Date.now();
    gemini.detachedSetupStatus = 'setting_mode';
    const stored = run({ gemini });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 82, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab);
    await coordinatorTestHooks.handleRequest({ type: 'content:hello', provider: 'gemini', url: 'https://gemini.google.com/app' }, {
      tab: { id: 82, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab,
      url: 'https://gemini.google.com/app',
    });
    expect((await getRun(stored.id))?.providerRuns.gemini?.status).toBe('setting_mode');
    await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(82, expect.objectContaining({
      type: 'content:start', status: 'setting_mode', resumeOnly: false,
    })));

    gemini.status = 'manual_required';
    gemini.detachedSetupStatus = undefined;
    await putRun({ ...stored, providerRuns: { gemini } });
    const result = await coordinatorTestHooks.handleRequest({
      type: 'content:state', runId: stored.id, provider: 'gemini', status: 'awaiting_ready',
    }, { tab: { id: 82, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab, url: 'https://gemini.google.com/app' });
    expect(result).toMatchObject({ ok: false, code: 'invalid_transition' });
  });

  it('interrupts a bound run after three reconciliation checks in another conversation', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9, 'researching') });
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/bound';
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 9, url: 'https://chatgpt.com/c/other' } as Browser.tabs.Tab);

    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();

    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'interrupted' });
    expect(platform.downloadText).toHaveBeenCalledWith(
      `${stored.downloadFolder}/FAILED-chatgpt.md`, expect.any(String),
    );
    expect(platform.sendTabEvent).toHaveBeenCalledWith(9, { type: 'content:stop', runId: stored.id });
  });

  it('keeps an auxiliary page recoverable without reconciliation failures', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9, 'researching') });
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/bound';
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 9, url: 'https://chatgpt.com/library' } as Browser.tabs.Tab);

    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();

    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('manual_required');
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.reconcileFailureCount).toBeUndefined();
    expect(platform.downloadText).not.toHaveBeenCalledWith(
      `${stored.downloadFolder}/FAILED-chatgpt.md`, expect.any(String),
    );
  });

  it('does not broadcast unchanged runs during repeated auxiliary-page reconciliation', async () => {
    const chatgpt = provider('chatgpt', 90, 'manual_required');
    chatgpt.conversationKey = 'https://chatgpt.com/c/bound';
    chatgpt.detachedAt = Date.now();
    const stored = run({ chatgpt });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 90, url: 'https://chatgpt.com/library' } as Browser.tabs.Tab);

    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();

    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'runs:changed' }));
    expect(platform.setBadge).toHaveBeenCalled();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('manual_required');
  });

  it('acknowledges repeated detached-page reports without repeated notifications or broadcasts', async () => {
    const chatgpt = provider('chatgpt', 901, 'researching');
    chatgpt.conversationKey = 'https://chatgpt.com/c/bound';
    const stored = run({ chatgpt });
    await putRun(stored);
    const message = { type: 'content:state', runId: stored.id, provider: 'chatgpt',
      status: 'manual_required', detail: 'Return to the original ChatGPT conversation to continue monitoring.',
      reason: 'provider_navigation', conversationKey: chatgpt.conversationKey } as const;
    const sender = contentSender(901, 'https://chatgpt.com/library');

    for (let index = 0; index < 4; index += 1) {
      expect((await coordinatorTestHooks.handleRequest(message, sender)).ok).toBe(true);
    }

    expect(platform.notify).toHaveBeenCalledTimes(1);
    expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.detachedAt).toBeTypeOf('number');
  });

  it('defers a queued capture on an auxiliary provider page and resumes it on the original conversation', async () => {
    const chatgpt = provider('chatgpt', 91, 'capturing');
    chatgpt.conversationKey = 'https://chatgpt.com/c/bound';
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    const report = 'A complete visible report retained while the user visits the library.';
    await putRun(stored);
    await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 91, state: 'queued',
      createdAt: Date.now(), attempts: 0,
      domMarkdown: report, domCitations: [],
    });
    tabsGet.mockResolvedValue({ id: 91, url: 'https://chatgpt.com/library' } as Browser.tabs.Tab);

    await coordinatorTestHooks.processCaptureQueue();
    expect(await getJob(id)).toMatchObject({ state: 'queued', attempts: 0, deferredForNavigation: true });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'manual_required', detachedAt: expect.any(Number), conversationKey: 'https://chatgpt.com/c/bound',
    });
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(91, expect.objectContaining({ type: 'capture:copy' }));

    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('manual_required');
    expect((await getJob(id))?.attempts).toBe(0);

    let clipboard = 'private clipboard';
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type?: string }).type === 'capture:copy-now') clipboard = report;
      return { ok: true, copyConfirmed: true };
    });
    tabsGet.mockResolvedValue({ id: 91, url: 'https://chatgpt.com/c/bound' } as Browser.tabs.Tab);
    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.waitForCaptureQueueIdle();

    expect(await getJob(id)).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'complete', detachedAt: undefined,
    });
    expect(await getCapture(id)).toMatchObject({ captureMethod: 'copy_only' });
  });

  it('defers a verified report during authentication and saves DOM-only after two minutes', async () => {
    const gemini = provider('gemini', 93, 'capturing');
    gemini.conversationKey = 'https://gemini.google.com/app/bound';
    const stored = run({ gemini });
    const id = `${stored.id}:gemini`;
    await putRun(stored);
    await putJob({ id, runId: stored.id, provider: 'gemini', tabId: 93, state: 'queued',
      createdAt: Date.now(), attempts: 0, domMarkdown: 'A verified Gemini report retained during sign-in.', domCitations: [] });
    tabsGet.mockResolvedValue({ id: 93, url: 'https://accounts.google.com/v3/signin' } as Browser.tabs.Tab);

    await coordinatorTestHooks.processCaptureQueue();
    const deferred = await getJob(id);
    expect(deferred).toMatchObject({ state: 'queued', deferredForNavigation: true, deferredAt: expect.any(Number), attempts: 0 });
    await putJob({ ...deferred!, deferredAt: Date.now() - 120_001 });
    await coordinatorTestHooks.processCaptureQueue();

    expect(await getJob(id)).toBeUndefined();
    expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only' });
    expect((await getRun(stored.id))?.providerRuns.gemini?.status).toBe('complete');
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(93, expect.objectContaining({ type: 'capture:copy-now' }));
  });

  it('saves a deferred DOM report immediately when its provider terminalizes', async () => {
    const chatgpt = provider('chatgpt', 94, 'quota_exhausted');
    chatgpt.conversationKey = 'https://chatgpt.com/c/bound';
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 94, state: 'queued',
      createdAt: Date.now(), attempts: 0, deferredForNavigation: true, deferredAt: Date.now(),
      domMarkdown: 'A verified report saved despite a later quota outcome.', domCitations: [] });
    tabsGet.mockResolvedValue({ id: 94, url: 'https://chatgpt.com/library' } as Browser.tabs.Tab);

    await coordinatorTestHooks.processCaptureQueue();

    expect(await getJob(id)).toBeUndefined();
    expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only' });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'quota_exhausted', captureId: id });
  });

  it('processes an unblocked capture independently while another capture save is stalled', async () => {
    const older = run({ chatgpt: provider('chatgpt', 941, 'manual_required') }, 'needs_attention');
    const later = run({ claude: provider('claude', 942, 'capturing') });
    const olderId = `${older.id}:chatgpt`;
    const laterId = `${later.id}:claude`;
    await putRun(older);
    await putRun(later);
    await putJob({
      id: olderId, runId: older.id, provider: 'chatgpt', tabId: 941,
      state: 'queued', createdAt: 1, attempts: 0,
      deferredForNavigation: true, deferredAt: Date.now(),
      domMarkdown: 'An older deferred report becomes ready while the queue worker is busy.', domCitations: [],
    });
    await putJob({
      id: laterId, runId: later.id, provider: 'claude', tabId: 942,
      state: 'queued', createdAt: 2, attempts: 0, tabUnavailable: true,
      domMarkdown: 'A later report keeps the first queue pass active until it is released.', domCitations: [],
    });
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
    platform.downloadText.mockImplementation(async (path) => {
      if (String(path).includes(later.reportFolder)) await downloadGate;
      return { id: 100 };
    });
    try {
      const worker = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(() => expect(platform.downloadText).toHaveBeenCalledWith(
        `${later.downloadFolder}/claude.md`, expect.any(String),
      ));
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:end', runId: older.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      await vi.waitFor(async () => expect(await getJob(olderId)).toBeUndefined());
      expect(await getCapture(olderId)).toMatchObject({ captureMethod: 'dom_only' });
      expect((await getRun(older.id))?.providerRuns.chatgpt?.status).toBe('complete');
      releaseDownload();
      await worker;

      expect(await getJob(laterId)).toBeUndefined();
      expect((await getRun(later.id))?.providerRuns.claude?.status).toBe('complete');
    } finally {
      releaseDownload();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      await deleteJob(olderId);
      await deleteJob(laterId);
    }
  });

  it('runs at most two capture tasks through slow report preparation at once', async () => {
    const storedRuns = [945, 946, 947].map((tabId) => run({ gemini: provider('gemini', tabId, 'capturing') }));
    const jobs = storedRuns.map((stored, index) => geminiCitationJob(stored, 945 + index, index + 1));
    const releases: Array<() => void> = [];
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => {
      const url = `https://canonical.test/bounded-${releases.length}`;
      releases.push(() => resolve({ url }));
    })));
    try {
      for (const stored of storedRuns) await putRun(stored);
      for (const job of jobs) await putJob(job);
      const drain = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      expect(coordinatorTestHooks.occupiedCaptureSlots()).toBe(2);
      expect(releases).toHaveLength(2);
      releases[0]!();
      await vi.waitFor(() => expect(releases).toHaveLength(3));
      releases[1]!();
      releases[2]!();
      await drain;
      for (const stored of storedRuns) {
        expect((await getRun(stored.id))?.status).toBe('complete');
      }
    } finally {
      for (const release of releases) release();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      for (const job of jobs) await deleteJob(job.id);
    }
  });

  it('keeps capturing other reports while two artifact saves are stuck', async () => {
    const storedRuns = [
      run({ chatgpt: provider('chatgpt', 9451, 'capturing') }),
      run({ claude: provider('claude', 9452, 'capturing') }),
      run({ grok: provider('grok', 9453, 'capturing') }),
    ];
    const jobs = storedRuns.map((stored, index): CaptureJob => {
      const providerId = Object.keys(stored.providerRuns)[0] as ProviderId;
      return {
        id: `${stored.id}:${providerId}`, runId: stored.id, provider: providerId,
        tabId: 9451 + index, state: 'queued', createdAt: index + 1, attempts: 0, tabUnavailable: true,
        domMarkdown: `A verified report ${index} must not wait for another report's file save.`, domCitations: [],
      };
    });
    let releaseSaves!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSaves = resolve; });
    platform.downloadText.mockImplementation(async (path) => {
      if (!String(path).includes(storedRuns[2]!.reportFolder)) await saveGate;
      return { id: 200 };
    });
    try {
      for (const stored of storedRuns) await putRun(stored);
      for (const job of jobs) await putJob(job);
      const drain = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(async () => expect(await getRun(storedRuns[2]!.id)).toMatchObject({
        status: 'complete', completedAt: expect.any(Number),
      }));
      for (const blocked of storedRuns.slice(0, 2)) {
        await vi.waitFor(() => expect(platform.downloadText.mock.calls.some(([path]) => String(path).includes(blocked.reportFolder))).toBe(true));
        expect((await getRun(blocked.id))?.completedAt).toBeTypeOf('number');
      }
      releaseSaves();
      await drain;
      for (const stored of storedRuns) {
        expect(await getRun(stored.id)).toMatchObject({ status: 'complete', completedAt: expect.any(Number) });
      }
    } finally {
      releaseSaves();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      for (const job of jobs) await deleteJob(job.id);
    }
  });

  it.each(['recovery settlement', 'finalization'])('keeps reconciling while a %s save is stuck', async (stuck) => {
    const recovering = stuck === 'recovery settlement';
    const blocked = recovering
      ? run({ chatgpt: provider('chatgpt', 9461, 'capturing') })
      : run({ chatgpt: provider('chatgpt', 9461, 'failed') }, 'complete');
    const monitored = run({ claude: provider('claude', 9462, 'researching') });
    const id = `${blocked.id}:chatgpt`;
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    platform.downloadText.mockImplementation(async (path) => {
      if (String(path).includes(blocked.reportFolder)) await saveGate;
      return { id: 200 };
    });
    tabsGet.mockRejectedValue(new Error('No tab with that ID.'));
    try {
      await putRun(blocked, recovering ? [] : [queueFailure(blocked, blocked.providerRuns.chatgpt!)]);
      await putRun(monitored);
      if (recovering) await putJob({
        id, runId: blocked.id, provider: 'chatgpt', tabId: 9461, state: 'paused',
        createdAt: Date.now(), attempts: 3, tabUnavailable: true,
        failurePending: true, domMarkdown: 'A paused report whose failure details are being saved slowly.', domCitations: [],
      });
      const sweeps = (async () => {
        for (let sweep = 0; sweep < 3; sweep += 1) await coordinatorTestHooks.sweepRuns();
        return 'swept';
      })();
      await expect(Promise.race([
        sweeps, new Promise((resolve) => setTimeout(() => resolve('blocked'), 1_000)),
      ])).resolves.toBe('swept');
      expect(platform.downloadText).toHaveBeenCalledWith(`${blocked.downloadFolder}/FAILED-chatgpt.md`, expect.any(String));
      expect((await getRun(monitored.id))?.providerRuns.claude?.status).toBe('interrupted');
      expect((await getRun(blocked.id))?.completedAt).toBeTypeOf('number');

      vi.mocked(browser.runtime.sendMessage).mockClear();
      releaseSave();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      expect(await getRun(blocked.id)).toMatchObject({ status: 'complete', completedAt: expect.any(Number) });
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'runs:changed', runs: expect.arrayContaining([expect.objectContaining({
          id: blocked.id, status: 'complete', completedAt: expect.any(Number),
        })]),
      }));
    } finally {
      releaseSave();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      await deleteJob(id);
    }
  });

  it('runs later captures when the oldest ones repeatedly fail to take their leases', async () => {
    const storedRuns = [9471, 9472, 9473, 9474].map((tabId) => run({ chatgpt: provider('chatgpt', tabId, 'capturing') }));
    const jobs = storedRuns.map((stored, index): CaptureJob => ({
      id: `${stored.id}:chatgpt`, runId: stored.id, provider: 'chatgpt', tabId: 9471 + index,
      state: 'queued', createdAt: index + 1, attempts: 0, tabUnavailable: true,
      domMarkdown: `A verified report ${index} queued while storage is nearly full.`, domCitations: [],
    }));
    const failing = new Set([jobs[0]!.id, jobs[1]!.id]);
    tabsGet.mockRejectedValue(new Error('No tab with that ID.'));
    const originalPut = IDBObjectStore.prototype.put;
    const leaseWrites = new Map<string, number>();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const stored of storedRuns) await putRun(stored);
      for (const job of jobs) await putJob(job);
      const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        const job = value as CaptureJob;
        if (this.name === 'jobs' && failing.has(job.id) && job.state === 'leased') {
          leaseWrites.set(job.id, (leaseWrites.get(job.id) ?? 0) + 1);
          throw new DOMException('storage full', 'QuotaExceededError');
        }
        return originalPut.call(this, value, key);
      });
      try {
        // Hold both failing claims until the scan has filled every slot with them.
        let releaseClaims!: () => void;
        const claimGate = new Promise<void>((resolve) => { releaseClaims = resolve; });
        const heldLocks = storedRuns.slice(0, 2).map((stored) => (
          coordinatorTestHooks.serializeCapture(`${stored.id}:chatgpt`, () => claimGate)
        ));
        const drain = coordinatorTestHooks.processCaptureQueue();
        await vi.waitFor(() => expect(coordinatorTestHooks.occupiedCaptureSlots()).toBe(2));
        expect(leaseWrites.size).toBe(0);
        releaseClaims();
        await Promise.all([...heldLocks, drain]);
        for (const stored of storedRuns.slice(2)) {
          expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
        }
        expect([...leaseWrites.values()]).toEqual([1, 1]);

        // Each alarm sweep grants a failed job exactly one more try.
        await coordinatorTestHooks.sweepRuns();
        await coordinatorTestHooks.waitForCaptureQueueIdle();
        expect([...leaseWrites.values()]).toEqual([2, 2]);
      } finally { putSpy.mockRestore(); }

      await coordinatorTestHooks.sweepRuns();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      for (const stored of storedRuns) {
        expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
      }
    } finally {
      consoleError.mockRestore();
      for (const job of jobs) await deleteJob(job.id);
    }
  });

  it('releases capture locks during slow copy work and rejects the superseded lease commit', async () => {
    const stored = run({
      chatgpt: provider('chatgpt', 943, 'capturing'),
      claude: provider('claude', 944, 'researching'),
    });
    const id = `${stored.id}:chatgpt`;
    const domReport = 'A durable DOM report wins after End supersedes an in-flight clipboard attempt.';
    const staleClipboard = 'A durable DOM report wins after End supersedes an in-flight clipboard attempt with stale clipboard text.';
    let clipboard = 'private clipboard';
    let releaseCopy!: () => void;
    const copyGate = new Promise<void>((resolve) => { releaseCopy = resolve; });
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type?: string }).type === 'capture:copy-now') {
        await copyGate;
        clipboard = staleClipboard;
        return { ok: true, copyConfirmed: true };
      }
      return undefined;
    });
    tabsGet.mockResolvedValue({ id: 943, url: 'https://chatgpt.com/' } as Browser.tabs.Tab);
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 943,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: domReport, domCitations: [],
      });

      const drain = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(
        943, expect.objectContaining({ type: 'capture:copy-now' }),
      ));
      await expect(coordinatorTestHooks.withCaptureAndRunLock(
        stored.id, 'chatgpt', async () => 'lock acquired',
      )).resolves.toBe('lock acquired');
      await expect(coordinatorTestHooks.reconcileRuns()).resolves.toBeUndefined();
      await expect(coordinatorTestHooks.interruptRemovedTab(944)).resolves.toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.claude?.status).toBe('interrupted');
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'runs:changed' }));
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:end', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      await vi.waitFor(async () => expect(await getCapture(id)).toMatchObject({
        captureMethod: 'dom_only', rawMarkdown: domReport,
      }));
      expect(await getJob(id)).toBeUndefined();

      releaseCopy();
      await drain;
      const copyRequests = platform.sendTabEvent.mock.calls.filter(([, event]) => (
        event as { type?: string }
      ).type === 'capture:copy-now');
      expect(copyRequests).toHaveLength(1);
      expect(browser.tabs.update).not.toHaveBeenCalledWith(943, { active: true });
      expect(clipboard).toBe('private clipboard');
      expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only', rawMarkdown: domReport });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
    } finally {
      releaseCopy();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      await deleteJob(id);
    }
  });

  it('starts the replacement for an ended capture while its cancelled task is still winding down', async () => {
    const storedRuns = [9481, 9482].map((tabId) => run({ gemini: provider('gemini', tabId, 'capturing') }));
    const jobs = storedRuns.map((stored, index) => geminiCitationJob(stored, 9481 + index, index + 1));
    const releases: Array<() => void> = [];
    const fetchSpy = vi.fn(async () => {
      // Only the two original tasks stall; the replacement resolves its citation at once.
      if (releases.length < 2) await new Promise<void>((resolve) => { releases.push(resolve); });
      return { url: 'https://canonical.test/ended' };
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      for (const stored of storedRuns) await putRun(stored);
      for (const job of jobs) await putJob(job);
      const drain = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:end', runId: storedRuns[0]!.id, provider: 'gemini',
      }, {})).resolves.toEqual({ ok: true });

      await vi.waitFor(async () => expect((await getRun(storedRuns[0]!.id))?.providerRuns.gemini?.status).toBe('complete'));
      expect((await getRun(storedRuns[1]!.id))?.providerRuns.gemini?.status).toBe('capturing');
      for (const release of releases) release();
      await drain;
      expect((await getRun(storedRuns[1]!.id))?.providerRuns.gemini?.status).toBe('complete');
    } finally {
      for (const release of releases) release();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      for (const job of jobs) await deleteJob(job.id);
    }
  });

  it('finishes a closed-tab report when a queue scan races the tab removal for its lease', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9483, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => { releaseLock = resolve; });
    tabsGet.mockRejectedValue(new Error('No tab with that ID.'));
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 9483, state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A verified report whose tab closes just as the queue picks it up.', domCitations: [],
      });
      // Queue the tab removal, then the scan's claim, behind one held capture lock.
      const held = coordinatorTestHooks.serializeCapture(id, () => lockGate);
      const firstTail = coordinatorTestHooks.captureTail(id);
      const removal = coordinatorTestHooks.interruptRemovedTab(9483);
      await vi.waitFor(() => expect(coordinatorTestHooks.captureTail(id)).not.toBe(firstTail));
      const removalTail = coordinatorTestHooks.captureTail(id);
      const drain = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(() => expect(coordinatorTestHooks.captureTail(id)).not.toBe(removalTail));
      releaseLock();
      await Promise.all([held, removal, drain]);
      await coordinatorTestHooks.waitForCaptureQueueIdle();

      expect(await getJob(id)).toBeUndefined();
      expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only' });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
    } finally {
      releaseLock();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      await deleteJob(id);
    }
  });

  it('keeps an in-flight capture running when End cannot requeue its job', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9484, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    const report = 'A verified report keeps copying when ending its provider hits a storage failure.';
    let clipboard = 'private clipboard';
    let releaseCopy!: () => void;
    const copyGate = new Promise<void>((resolve) => { releaseCopy = resolve; });
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type?: string }).type !== 'capture:copy-now') return undefined;
      await copyGate;
      clipboard = report;
      return { ok: true, copyConfirmed: true };
    });
    tabsGet.mockResolvedValue({ id: 9484, url: 'https://chatgpt.com/' } as Browser.tabs.Tab);
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 9484, state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: report, domCitations: [],
      });
      const drain = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(
        9484, expect.objectContaining({ type: 'capture:copy-now' }),
      ));
      const originalPut = IDBObjectStore.prototype.put;
      const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (this.name === 'jobs' && (value as CaptureJob).id === id) {
          throw new DOMException('storage full', 'QuotaExceededError');
        }
        return originalPut.call(this, value, key);
      });
      try {
        await expect(coordinatorTestHooks.handleRequest({
          type: 'provider:end', runId: stored.id, provider: 'chatgpt',
        }, {})).resolves.toMatchObject({ ok: false });
      } finally { putSpy.mockRestore(); }

      releaseCopy();
      await drain;
      expect(await getJob(id)).toBeUndefined();
      expect(await getCapture(id)).toMatchObject({ captureMethod: 'copy_only', rawMarkdown: report });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
      expect(clipboard).toBe('private clipboard');
    } finally {
      releaseCopy();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      await deleteJob(id);
    }
  });

  it('links an already-persisted report before handling navigation to another conversation', async () => {
    const chatgpt = provider('chatgpt', 95, 'capturing');
    chatgpt.conversationKey = 'https://chatgpt.com/c/bound';
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putCapture(id, { rawMarkdown: 'Durably accepted report', normalizedMarkdown: 'Durably accepted report',
      citations: [], captureMethod: 'copy_only', unplacedCitationCount: 0, capturedAt: Date.now(), urlsResolved: 0, urlsUnresolved: 0 });
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 95, state: 'queued',
      createdAt: Date.now(), attempts: 0, domMarkdown: 'Verified DOM report', domCitations: [] });
    tabsGet.mockResolvedValue({ id: 95, url: 'https://chatgpt.com/c/other' } as Browser.tabs.Tab);

    await coordinatorTestHooks.processCaptureQueue();

    expect(await getJob(id)).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', captureId: id });
    expect(platform.downloadText).not.toHaveBeenCalled();
  });

  it.each([
    'https://chatgpt.com/c/other',
    'https://example.com/away',
  ])('preserves a verified queued capture without unsafe copying after navigation to %s', async (url) => {
    const chatgpt = provider('chatgpt', 92, 'capturing');
    chatgpt.conversationKey = 'https://chatgpt.com/c/bound';
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 92, state: 'queued', createdAt: Date.now(), attempts: 0,
      domMarkdown: 'A report from the original conversation must not be copied from a different conversation.', domCitations: [],
    });
    tabsGet.mockResolvedValue({ id: 92, url } as Browser.tabs.Tab);

    await coordinatorTestHooks.processCaptureQueue();

    expect(await getJob(id)).toBeUndefined();
    expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only' });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'interrupted', captureId: id,
      saveReceipt: { requestedRelativePath: `${stored.downloadFolder}/chatgpt.md` },
    });
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(92, expect.objectContaining({ type: 'capture:copy-now' }));
  });

  it('settles and broadcasts an interrupted provider when navigation leaves no usable DOM report', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9201, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 9201, state: 'queued',
      createdAt: Date.now(), attempts: MAX_CAPTURE_ATTEMPTS - 1,
      domMarkdown: 'short', domCitations: [] });
    tabsGet.mockResolvedValue({ id: 9201, url: 'https://example.com/other' } as Browser.tabs.Tab);
    await coordinatorTestHooks.processCaptureQueue();
    expect(await getJob(id)).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('interrupted');
    expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/FAILED-chatgpt.md`, expect.any(String));
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'runs:changed' }));
  });

  it('does not bypass fresh-lease backoff when a failed task finalizer rescans the queue', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9202, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 9202, state: 'queued',
      createdAt: Date.now(), attempts: 0, tabUnavailable: true, domMarkdown: 'short', domCitations: [],
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { await coordinatorTestHooks.processCaptureQueue(); }
    finally { consoleError.mockRestore(); }
    expect(await getJob(id)).toMatchObject({
      state: 'leased', attempts: 1, leaseToken: undefined, leasedAt: expect.any(Number),
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('capturing');
    await deleteJob(id);
    const cleanup = (await getRun(stored.id))!;
    cleanup.providerRuns.chatgpt!.status = 'abandoned';
    cleanup.providerRuns.chatgpt!.completedAt = Date.now();
    cleanup.status = 'complete';
    cleanup.completedAt = Date.now();
    await putRun(cleanup);
  });

  it('interrupts an invalid legacy binding instead of rebinding it during reconciliation', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 10, 'researching') });
    stored.providerRuns.chatgpt!.conversationKey = 'legacy-conversation-key';
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 10, url: 'https://chatgpt.com/c/current' } as Browser.tabs.Tab);

    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();
    await coordinatorTestHooks.reconcileRuns();

    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'interrupted', conversationKey: 'legacy-conversation-key',
    });
  });

  it('marks a positively removed provider tab interrupted immediately', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 808, 'researching') });
    await putRun(stored);
    await coordinatorTestHooks.interruptRemovedTab(808);
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('interrupted');
  });

  it('ignores extension-driven activation but records genuine non-run activation', () => {
    vi.useFakeTimers();
    coordinatorTestHooks.setKnownRunTabs([]);
    const baseline = coordinatorTestHooks.getLastNonRunInteractionAt();
    coordinatorTestHooks.markExpectedTabActivation(10, 1000);
    expect(coordinatorTestHooks.recordTabActivation(10, 1500)).toBe(false);
    expect(coordinatorTestHooks.getLastNonRunInteractionAt()).toBe(baseline);
    expect(coordinatorTestHooks.recordTabActivation(11, 2000)).toBe(true);
    expect(coordinatorTestHooks.getLastNonRunInteractionAt()).toBe(2000);
  });

  it('uses exact origins and follows adapter URL-resolution configuration', async () => {
    expect(coordinatorTestHooks.isProviderUrl('https://chatgpt.com/c/123', 'chatgpt')).toBe(true);
    expect(coordinatorTestHooks.isProviderUrl('https://chatgpt.com.evil.test/', 'chatgpt')).toBe(false);
    const prior = ADAPTERS.chatgpt.urlResolution;
    ADAPTERS.chatgpt.urlResolution = 'follow_redirect';
    vi.stubGlobal('fetch', vi.fn(async () => ({ url: 'https://canonical.test/article' })));
    try {
      const result = await coordinatorTestHooks.resolveCitationUrls('chatgpt', [{
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/test',
        contextBefore: '', contextAfter: '', domOrder: 0,
      }]);
      expect(result.resolved).toBe(1);
      expect(result.citations[0]?.url).toBe('https://canonical.test/article');
    } finally {
      ADAPTERS.chatgpt.urlResolution = prior;
    }
  });

  it('ignores redirect-cache read and write failures without losing the canonical URL', async () => {
    const previous = ADAPTERS.chatgpt.urlResolution;
    ADAPTERS.chatgpt.urlResolution = 'follow_redirect';
    vi.stubGlobal('fetch', vi.fn(async () => ({ url: 'https://canonical.test/recovered' })));
    const citation = { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/cache-error',
      contextBefore: '', contextAfter: '', domOrder: 0 };
    const originalGet = IDBObjectStore.prototype.get;
    const originalPut = IDBObjectStore.prototype.put;
    const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      if (this.name === 'redirects') throw new Error('temporary cache read failure');
      return originalGet.call(this, key);
    });
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'redirects') throw new Error('temporary cache write failure');
      return originalPut.call(this, value, key);
    });
    try {
      const result = await coordinatorTestHooks.resolveCitationUrls('chatgpt', [citation]);
      expect(result).toMatchObject({ resolved: 1, unresolved: 0,
        citations: [{ url: 'https://canonical.test/recovered' }] });
    } finally {
      getSpy.mockRestore();
      putSpy.mockRestore();
      ADAPTERS.chatgpt.urlResolution = previous;
    }
  });

  it('saves an exhausted job from its durable DOM fallback', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 909, 'capturing') });
    await putRun(stored);
    await putJob({
      id: `${stored.id}:chatgpt`,
      runId: stored.id,
      provider: 'chatgpt',
      tabId: 909,
      state: 'queued',
      createdAt: Date.now(),
      attempts: MAX_CAPTURE_ATTEMPTS,
      domMarkdown: 'A sufficiently long DOM report that will not be processed.',
      domCitations: [],
    });

    await coordinatorTestHooks.processCaptureQueue();
    expect(await nextCaptureJob()).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'complete',
      degraded: true,
    });
    expect(await getCapture(`${stored.id}:chatgpt`)).toMatchObject({ captureMethod: 'dom_only' });
  });

  it('pauses repeated capture writes, ends the run, and upgrades only an explicit DOM retry', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9091, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 9091, state: 'queued',
      createdAt: Date.now(), attempts: MAX_CAPTURE_ATTEMPTS - 1, tabUnavailable: true,
      domMarkdown: 'A verified DOM report retained through a capture-storage failure.', domCitations: [] });
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'captures') throw new DOMException('storage full', 'QuotaExceededError');
      return originalPut.call(this, value, key);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { await coordinatorTestHooks.processCaptureQueue(); }
    finally { putSpy.mockRestore(); consoleError.mockRestore(); }
    expect(await getJob(id)).toMatchObject({ state: 'paused', tabUnavailable: true });
    expect(await nextCaptureJob()).toBeUndefined();
    expect(await getRun(stored.id)).toMatchObject({ status: 'complete', completedAt: expect.any(Number),
      providerRuns: { chatgpt: { status: 'failed', captureRecoveryPending: true } } });
    expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/FAILED-chatgpt.md`, expect.any(String));
    expect(platform.notify).toHaveBeenCalledWith(`attention:${stored.id}:chatgpt`, expect.stringContaining('retry'), expect.any(String));

    platform.sendTabEvent.mockClear();
    const response = await coordinatorTestHooks.handleRequest({ type: 'provider:retry-capture', runId: stored.id, provider: 'chatgpt' }, {});
    expect(response.ok).toBe(true);
    await coordinatorTestHooks.waitForCaptureQueueIdle();
    expect(platform.sendTabEvent).toHaveBeenCalledWith(9091, { type: 'content:stop', runId: stored.id });
    expect(await getJob(id)).toBeUndefined();
    expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only' });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'complete', captureRecoveryPending: undefined, degraded: true,
      saveReceipt: { requestedRelativePath: `${stored.downloadFolder}/chatgpt.md` },
    });
  });

  it('returns from Retry after durable scheduling while report preparation is still blocked', async () => {
    const gemini = provider('gemini', 90910, 'failed');
    gemini.statusDetail = CAPTURE_STORAGE_FAILURE_DETAIL;
    gemini.captureRecoveryPending = true;
    const stored = run({ gemini }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:gemini`;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    const fetchSpy = vi.fn(async () => {
      await fetchGate;
      return { url: 'https://canonical.test/retry' };
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'gemini', tabId: 90910,
        state: 'paused', createdAt: Date.now(), attempts: 3, tabUnavailable: true,
        domMarkdown: 'A retained Grok report remains durable while citation preparation is blocked.',
        domCitations: [{
          url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/retry',
          contextBefore: 'citation', contextAfter: 'preparation', domOrder: 0,
        }],
      });

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:retry-capture', runId: stored.id, provider: 'gemini',
      }, {})).resolves.toEqual({ ok: true });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());
      expect((await getRun(stored.id))?.providerRuns.gemini).toMatchObject({
        status: 'capturing', captureRecoveryInProgress: true, captureRecoveryReason: 'storage_failure',
      });
      expect(await getJob(id)).toMatchObject({ state: 'leased', leaseToken: expect.any(String) });

      releaseFetch();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      expect((await getRun(stored.id))?.providerRuns.gemini).toMatchObject({
        status: 'complete', captureRecoveryInProgress: undefined, captureId: id,
      });
    } finally {
      releaseFetch();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      await deleteJob(id);
    }
  });

  it('broadcasts a recovered capturing transition before slow report preparation finishes', async () => {
    const stored = run({ gemini: provider('gemini', 90917, 'researching') });
    const id = `${stored.id}:gemini`;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    const fetchSpy = vi.fn(async () => {
      await fetchGate;
      return { url: 'https://canonical.test/prepared' };
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'gemini', tabId: 90917,
        state: 'queued', createdAt: Date.now(), attempts: 0, tabUnavailable: true,
        domMarkdown: 'A verified report remains visible while its citation metadata is prepared.',
        domCitations: [{
          url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/prepared',
          contextBefore: 'citation', contextAfter: 'metadata', domOrder: 0,
        }],
      });
      const drain = coordinatorTestHooks.processCaptureQueue();
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());
      const broadcasts = vi.mocked(browser.runtime.sendMessage).mock.calls
        .filter(([message]) => (message as { type?: string }).type === 'runs:changed');
      expect(broadcasts.some(([message]) => {
        const changed = message as unknown as { runs: Run[] };
        return changed.runs.some((candidate) => candidate.id === stored.id
          && candidate.providerRuns.gemini?.status === 'capturing');
      })).toBe(true);
      releaseFetch();
      await drain;
    } finally {
      releaseFetch();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      await deleteJob(id);
    }
  });

  it('clears unavailable recovery after Retry report and allows saving failed details', async () => {
    const chatgpt = provider('chatgpt', 90911, 'failed');
    chatgpt.captureRecoveryPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest({
      type: 'provider:retry-capture', runId: stored.id, provider: 'chatgpt',
    }, {})).resolves.toMatchObject({ ok: false, code: 'invalid_transition' });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'failed' });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureRecoveryPending).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.statusDetail).toContain('No retained report');
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'runs:changed' }));
    await expect(coordinatorTestHooks.handleRequest({
      type: 'provider:save', runId: stored.id, provider: 'chatgpt',
    }, {})).resolves.toMatchObject({ ok: true });
    await coordinatorTestHooks.saves.idle();
    expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/FAILED-chatgpt.md`, expect.any(String));
  });

  it('reads an unrecoverable raw job once, deletes it, and clears retry state', async () => {
    const chatgpt = provider('chatgpt', 90914, 'failed');
    chatgpt.captureRecoveryPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 90914,
        state: 'paused', createdAt: Date.now(), attempts: 3, domMarkdown: ' ', domCitations: [],
      });
      const originalGet = IDBObjectStore.prototype.get;
      let jobReads = 0;
      const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
        if (this.name === 'jobs' && key === id) jobReads += 1;
        return originalGet.call(this, key);
      });
      try {
        await expect(coordinatorTestHooks.handleRequest({
          type: 'provider:retry-capture', runId: stored.id, provider: 'chatgpt',
        }, {})).resolves.toMatchObject({ ok: false, code: 'invalid_transition' });
      } finally { getSpy.mockRestore(); }
      expect(jobReads).toBe(1);
      expect(await getRawJob(id)).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureRecoveryPending).toBeUndefined();
    } finally { await deleteJob(id); }
  });

  it('keeps a malformed retained report and pauses retry for review', async () => {
    const chatgpt = provider('chatgpt', 90916, 'failed');
    chatgpt.captureRecoveryPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    const report = 'A malformed but substantive retained report must remain available for manual review.';
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 90916,
        state: 'paused', createdAt: Date.now(), attempts: 3, domMarkdown: report, domCitations: [],
      });
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:retry-capture', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toMatchObject({ ok: false, code: 'capture_review_required' });
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        captureRecoveryPending: undefined, captureReviewPending: true,
      });
      const database = await openDB('deep-research-fan-out', 4);
      expect(await database.get('jobs', id)).toMatchObject({ domMarkdown: report });
      database.close();
    } finally { await deleteJob(id); }
  });

  it('clears unavailable recovery in one broadcast during reconciliation', async () => {
    const chatgpt = provider('chatgpt', 90912, 'failed');
    chatgpt.captureRecoveryPending = true;
    const claude = provider('claude', 90913, 'failed');
    claude.captureRecoveryPending = true;
    const stored = run({ chatgpt, claude }, 'complete');
    stored.completedAt = Date.now();
    await putRun(stored);
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'failed' });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureRecoveryPending).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.claude?.captureRecoveryPending).toBeUndefined();
    const broadcasts = vi.mocked(browser.runtime.sendMessage).mock.calls
      .filter(([message]) => (message as { type?: string }).type === 'runs:changed');
    expect(broadcasts).toHaveLength(1);
    const broadcastRun = (broadcasts[0]?.[0] as unknown as { runs: Run[] }).runs
      .find((candidate) => candidate.id === stored.id);
    expect(broadcastRun?.providerRuns.chatgpt?.captureRecoveryPending).toBeUndefined();
    expect(broadcastRun?.providerRuns.claude?.captureRecoveryPending).toBeUndefined();
  });

  it('deletes an unusable recovery job and clears stale actions during reconciliation', async () => {
    const chatgpt = provider('chatgpt', 90915, 'failed');
    chatgpt.captureRecoveryPending = true;
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 90915,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'Too short', domCitations: [],
      });
      await coordinatorTestHooks.reconcileRuns();
      expect(await getRawJob(id)).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'failed' });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureRecoveryPending).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
    } finally { await deleteJob(id); }
  });

  it('reconciles a paused storage failure when its first state write failed', async () => {
    const stored = run({ claude: provider('claude', 9092, 'capturing') });
    const id = `${stored.id}:claude`;
    await putRun(stored);
    await putJob({ id, runId: stored.id, provider: 'claude', tabId: 9092, state: 'queued',
      createdAt: Date.now(), attempts: MAX_CAPTURE_ATTEMPTS - 1, tabUnavailable: true,
      domMarkdown: 'A verified Claude DOM report retained while state writes fail.', domCitations: [] });
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'captures' || (this.name === 'runs' && (value as Run).providerRuns.claude?.status === 'failed')) {
        throw new DOMException('storage full', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { await coordinatorTestHooks.processCaptureQueue(); }
    finally { putSpy.mockRestore(); consoleError.mockRestore(); }
    expect(await getJob(id)).toMatchObject({ state: 'paused' });
    expect((await getRun(stored.id))?.providerRuns.claude?.status).toBe('capturing');
    expect(platform.notify).toHaveBeenCalledWith(
      `attention:${stored.id}:claude`, expect.stringContaining('retry'), expect.any(String),
    );
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.claude).toMatchObject({ status: 'failed', captureRecoveryPending: true });
    expect(platform.sendTabEvent).toHaveBeenCalledWith(9092, { type: 'content:stop', runId: stored.id });
    expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/FAILED-claude.md`, expect.any(String));
  });

  it('marks and notifies a storage failure when pausing the retained job cannot be persisted', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 90922, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 90922, state: 'queued',
      createdAt: Date.now(), attempts: MAX_CAPTURE_ATTEMPTS - 1, tabUnavailable: true,
      domMarkdown: 'A verified report remains leased when its paused state cannot be persisted.', domCitations: [],
    });
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'captures'
        || (this.name === 'jobs' && (value as CaptureJob).id === id && (value as CaptureJob).state === 'paused')) {
        throw new DOMException('storage full', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try { await coordinatorTestHooks.processCaptureQueue(); }
    finally { putSpy.mockRestore(); consoleError.mockRestore(); }

    expect(await getJob(id)).toMatchObject({ state: 'leased', leaseToken: expect.any(String) });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'failed', captureRecoveryPending: true, captureRecoveryReason: 'storage_failure',
    });
    expect(platform.notify).toHaveBeenCalledWith(
      `attention:${stored.id}:chatgpt`, expect.stringContaining('retry'), expect.any(String),
    );
    await deleteJob(id);
  });

  it('repairs a nonterminal paused job in the same sweep despite recovery flags', async () => {
    const chatgpt = provider('chatgpt', 90924, 'capturing');
    chatgpt.captureRecoveryPending = true;
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 90924,
        state: 'paused', createdAt: Date.now(), attempts: 3, tabUnavailable: true,
        domMarkdown: 'A verified paused report must repair its provider without another alarm.', domCitations: [],
      });

      await coordinatorTestHooks.reconcileRuns();

      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'failed', captureRecoveryPending: true, captureReviewPending: undefined,
      });
      expect(await getRawJob(id)).toBeDefined();
    } finally { await deleteJob(id); }
  });

  it('normalizes contradictory recovery flags on a failed provider to Retry only', async () => {
    const chatgpt = provider('chatgpt', 90925, 'failed');
    chatgpt.statusDetail = CAPTURE_STORAGE_FAILURE_DETAIL;
    chatgpt.captureRecoveryPending = true;
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 90925,
        state: 'paused', createdAt: Date.now(), attempts: 3, tabUnavailable: true,
        domMarkdown: 'A valid paused report must expose Retry without stale review actions.', domCitations: [],
      });

      await coordinatorTestHooks.reconcileRuns();

      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'failed', captureRecoveryPending: true, captureReviewPending: undefined,
        captureRecoveryInProgress: undefined, captureRecoveryReason: 'storage_failure',
      });
    } finally { await deleteJob(id); }
  });

  it('offers malformed retained text for review without failing an active provider', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 90926, 'researching') });
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 90926,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'Malformed retained text remains reviewable while research stays active.', domCitations: [],
      });

      await coordinatorTestHooks.reconcileRuns();

      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'researching', captureReviewPending: true, captureRecoveryPending: undefined,
      });
      expect(platform.downloadText).not.toHaveBeenCalledWith(
        `${stored.downloadFolder}/FAILED-chatgpt.md`, expect.any(String),
      );
    } finally { await deleteJob(id); }
  });

  it('offers Retry for an unflagged paused job owned by an already-terminal provider', async () => {
    const chatgpt = provider('chatgpt', 90927, 'abandoned');
    chatgpt.completedAt = Date.now();
    chatgpt.statusDetail = 'Ended by the user.';
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 90927,
        state: 'paused', createdAt: Date.now(), attempts: 3, tabUnavailable: true,
        domMarkdown: 'A terminal provider still owns a usable paused report for manual Retry.', domCitations: [],
      });

      await coordinatorTestHooks.reconcileRuns();

      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'abandoned', captureRecoveryPending: true, captureReviewPending: undefined,
      });
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:retry-capture', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'abandoned', statusDetail: 'Ended by the user.', captureId: id,
        captureRecoveryInProgress: undefined,
      });
    } finally { await deleteJob(id); }
  });

  it('resumes current-session monitoring after a malformed recovery report is discarded', async () => {
    const chatgpt = provider('chatgpt', 90928, 'failed');
    chatgpt.statusDetail = CAPTURE_STORAGE_FAILURE_DETAIL;
    chatgpt.captureRecoveryPending = true;
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const path = `${stored.downloadFolder}/FAILED-chatgpt.md`;
    chatgpt.delivery = { attemptId: 'old', state: 'uncertain', destination: 'downloads', path };
    chatgpt.saveReceipt = { destination: 'downloads', requestedRelativePath: path, savedAt: 1 };
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 90928,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'A malformed retained report can be discarded before monitoring resumes safely.', domCitations: [],
      });
      tabsGet.mockResolvedValue({ id: 90928, url: 'https://chatgpt.com/' } as Browser.tabs.Tab);
      await coordinatorTestHooks.reconcileRuns();
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'failed', captureRecoveryPending: undefined, captureReviewPending: true,
      });

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });

      const resumed = (await getRun(stored.id))?.providerRuns.chatgpt;
      expect(resumed).toMatchObject({
        status: 'capturing', captureRecoveryPending: undefined, captureReviewPending: undefined,
      });
      // The old failure file says nothing about a provider that is running again.
      expect(resumed?.delivery).toBeUndefined();
      expect(resumed?.saveReceipt).toBeUndefined();
      expect(platform.sendTabEvent).toHaveBeenCalledWith(90928, expect.objectContaining({
        type: 'content:start', runId: stored.id, resumeOnly: true,
      }));

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:end', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      await coordinatorTestHooks.saves.idle();
      expect(await getRun(stored.id)).toMatchObject({
        status: 'complete', completedAt: stored.completedAt, providerRuns: { chatgpt: { status: 'abandoned' } },
      });
    } finally { await deleteJob(id); }
  });

  it('uses only read transactions when recovery classification needs no normalization', async () => {
    const chatgpt = provider('chatgpt', 90929, 'failed');
    chatgpt.captureReviewPending = true;
    chatgpt.completedAt = Date.now();
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 90929,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'Already-classified malformed retained text needs no further normalization.', domCitations: [],
      });
      const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
      try {
        await coordinatorTestHooks.reconcileCaptureRecoveryRecords(stored.id, 'chatgpt');
        expect(transactionSpy.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
      } finally { transactionSpy.mockRestore(); }
    } finally { await deleteJob(id); }
  });

  it('continues finalizing other runs when capture queue persistence fails', async () => {
    const active = run({ chatgpt: provider('chatgpt', 90921, 'capturing') });
    const terminal = run({ claude: provider('claude', 90922, 'failed') }, 'complete');
    const id = `${active.id}:chatgpt`;
    try {
      await putRun(active);
      await putRun(terminal);
      await putJob({
        id, runId: active.id, provider: 'chatgpt', tabId: 90921,
        state: 'queued', createdAt: Date.now(), attempts: 0, tabUnavailable: true,
        domMarkdown: 'A retained report whose lease cannot be persisted during storage pressure.', domCitations: [],
      });
      tabsGet.mockResolvedValue({ id: 90921, url: 'https://chatgpt.com/c/recovery' } as Browser.tabs.Tab);
      const originalPut = IDBObjectStore.prototype.put;
      let failedJobWrites = 0;
      const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        if (this.name === 'jobs' && (value as CaptureJob).id === id) {
          failedJobWrites += 1;
          throw new DOMException('storage full', 'QuotaExceededError');
        }
        return originalPut.call(this, value, key);
      });
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await coordinatorTestHooks.reconcileRuns();
        await coordinatorTestHooks.waitForCaptureQueueIdle();
        expect(failedJobWrites).toBeGreaterThan(0);
      }
      finally { putSpy.mockRestore(); consoleError.mockRestore(); }
      expect(await getRun(terminal.id)).toMatchObject({ status: 'complete', completedAt: expect.any(Number) });
    } finally { await deleteJob(id); }
  });

  it('surfaces malformed recovery reports for review when Retry is requested', async () => {
    const chatgpt = provider('chatgpt', 90923, 'failed');
    chatgpt.captureRecoveryPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 90923,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'A malformed retained report must remain available for review.', domCitations: [],
      });
      await coordinatorTestHooks.reconcileRuns();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureRecoveryPending).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBe(true);
      expect(await getRawJob(id)).toBeDefined();
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:retry-capture', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toMatchObject({ ok: false, code: 'capture_review_required' });
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        captureRecoveryPending: undefined, captureReviewPending: true,
      });
      expect(await getRawJob(id)).toBeDefined();
    } finally { await deleteJob(id); }
  });

  it('persists a short DOM-backed reply when an owned Copy control established completion', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 909, 'capturing') });
    await putRun(stored);
    await putJob({
      id: `${stored.id}:chatgpt`, runId: stored.id, provider: 'chatgpt', tabId: 909,
      state: 'queued', createdAt: Date.now(), attempts: MAX_CAPTURE_ATTEMPTS,
      tabUnavailable: true, domMarkdown: 'OK', domCitations: [], copyControlObserved: true,
    });
    await coordinatorTestHooks.processCaptureQueue();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
    expect(await getCapture(`${stored.id}:chatgpt`)).toMatchObject({ rawMarkdown: 'OK', captureMethod: 'dom_only' });
  });

  it('saves a short verified Gemini fallback with its warning after the tab leaves', async () => {
    const gemini = { ...provider('gemini', 9201, 'capturing'), submission: 'confirmed' as const };
    const stored = run({ gemini });
    const markdown = 'Your report is ready.\n\nShared title';
    const warning = 'Gemini’s full report did not open.';
    await putRun(stored);
    await putJob({
      id: `${stored.id}:gemini`, runId: stored.id, provider: 'gemini', tabId: gemini.tabId,
      state: 'queued', createdAt: Date.now(), attempts: MAX_CAPTURE_ATTEMPTS, tabUnavailable: true,
      domMarkdown: markdown, domCitations: [], domOnly: true, copyControlObserved: false, sourceWarnings: [warning],
    });
    await coordinatorTestHooks.processCaptureQueue();
    const saved = (await getRun(stored.id))?.providerRuns.gemini;
    expect(saved).toMatchObject({ status: 'complete', degraded: true });
    expect(await getCapture(saved?.captureId)).toMatchObject({ rawMarkdown: markdown, sourceWarnings: [warning] });
    expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/gemini.md`, expect.stringContaining(warning));
  });

  it('treats a durable report as complete despite a late timeout or navigation attention state', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9101, 'manual_required') }, 'needs_attention');
    const id = `${stored.id}:chatgpt`;
    stored.providerRuns.chatgpt!.researchTimedOutAt = Date.now();
    stored.providerRuns.chatgpt!.detachedAt = Date.now();
    await putRun(stored);
    await putCapture(id, { rawMarkdown: 'Saved report', normalizedMarkdown: 'Saved report', citations: [],
      captureMethod: 'dom_only', unplacedCitationCount: 0, capturedAt: Date.now(), urlsResolved: 0, urlsUnresolved: 0 });

    await coordinatorTestHooks.completeProviderCapture(stored.id, 'chatgpt', id);

    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', captureId: id, degraded: true });
    expect(platform.downloadText).not.toHaveBeenCalled();
  });

  it('retains an orphaned verified capture job instead of deleting its report', async () => {
    const id = `missing-${crypto.randomUUID()}:chatgpt`;
    await putJob({ id, runId: id.split(':')[0]!, provider: 'chatgpt', tabId: 9102,
      state: 'queued', createdAt: Date.now(), attempts: 0,
      domMarkdown: 'A verified report waiting for its run record to be recovered.', domCitations: [] });

    await coordinatorTestHooks.processCaptureQueue();

    expect(await getJob(id)).toMatchObject({ state: 'orphaned', orphanedAt: expect.any(Number),
      domMarkdown: expect.stringContaining('verified report') });
    expect(await nextCaptureJob()).toBeUndefined();
    await deleteJob(id);
  });

  it('moves a legacy job with a missing lease into orphan cleanup without losing its report', async () => {
    const runId = `missing-${crypto.randomUUID()}`;
    const id = `${runId}:chatgpt`;
    const report = 'A verified legacy DOM report remains retained while its missing run is recovered.';
    try {
      await putLegacyJob({
        id, runId, provider: 'chatgpt', tabId: 91021, state: 'leased',
        createdAt: Date.now(), attempts: 1, domMarkdown: report, domCitations: [],
      });
      await coordinatorTestHooks.processCaptureQueue();
      const orphan = await getJob(id);
      expect(orphan).toMatchObject({ state: 'orphaned', domMarkdown: report });
      await putJob({ ...orphan!, orphanedAt: Date.now() - ORPHAN_JOB_RETENTION_MS - 1 });
      await coordinatorTestHooks.processCaptureQueue();
      expect(await getJob(id)).toBeUndefined();
    } finally { await deleteJob(id); }
  });

  it('resumes an orphan when its run reappears and expires one after seven days', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9103, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 9103, state: 'orphaned',
      createdAt: Date.now() - ORPHAN_JOB_RETENTION_MS, orphanedAt: Date.now() - ORPHAN_JOB_RETENTION_MS + 1000,
      attempts: 0, tabUnavailable: true, domMarkdown: 'A restored orphan DOM report with enough text to be usable.', domCitations: [] });
    expect(await nextCaptureJob()).toBeUndefined();
    await putRun(stored);
    await coordinatorTestHooks.processCaptureQueue();
    expect(await getJob(id)).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');

    const expiredId = `expired-${crypto.randomUUID()}:chatgpt`;
    await putJob({ id: expiredId, runId: expiredId.split(':')[0]!, provider: 'chatgpt', tabId: 9104,
      state: 'orphaned', createdAt: Date.now() - ORPHAN_JOB_RETENTION_MS,
      orphanedAt: Date.now() - ORPHAN_JOB_RETENTION_MS - 1, attempts: 0,
      domMarkdown: 'An expired verified orphan report with enough report text.', domCitations: [] });
    await coordinatorTestHooks.processCaptureQueue();
    expect(await getJob(expiredId)).toBeUndefined();
  });

  it('does not classify a reused tab ID once browser recovery marked its job unavailable', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9105, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 9105, state: 'queued',
      createdAt: Date.now(), attempts: 0, tabUnavailable: true,
      domMarkdown: 'A verified report recovered from DOM after browser restart.', domCitations: [] });
    tabsGet.mockResolvedValue({ id: 9105, url: 'https://example.com/unrelated' } as Browser.tabs.Tab);
    await coordinatorTestHooks.processCaptureQueue();
    expect(tabsGet).not.toHaveBeenCalled();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
    expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only' });
  });

  it('persists a partial research trail and marks the completed provider degraded', async () => {
    const copiedReport = 'A sufficiently long copied research report for the capture pipeline.';
    platform.readClipboard.mockResolvedValue(copiedReport);
    const stored = run({ grok: provider('grok', 911, 'capturing') });
    await putRun(stored);
    await putJob({
      id: `${stored.id}:grok`,
      runId: stored.id,
      provider: 'grok',
      tabId: 911,
      state: 'queued',
      createdAt: Date.now(),
      attempts: 0,
      domMarkdown: copiedReport,
      domCitations: [],
      researchTrail: {
        reportedResultCount: 2,
        searches: [{
          kind: 'web',
          query: 'partial search',
          expectedResultCount: 2,
          results: [{ url: 'https://example.com/result', title: 'Captured result' }],
        }],
        openedPages: [],
        warnings: [],
      },
      tabUnavailable: true,
    });

    await coordinatorTestHooks.processCaptureQueue();

    const updated = await getRun(stored.id);
    expect(updated?.providerRuns.grok).toMatchObject({ status: 'complete', degraded: true });
    const capture = await getCapture(updated?.providerRuns.grok?.captureId);
    expect(capture?.researchTrail).toMatchObject({
      expectedResultCount: 2,
      capturedResultCount: 1,
      complete: false,
    });
    expect(capture?.researchTrail?.warnings).toContain('Search 1 expected 2 results but captured 1.');
  });

  it('rejects an unchanged clipboard and restores the sentinel without exposing prior text', async () => {
    vi.useFakeTimers();
    const privateText = 'Previously copied private material that must never become a report.';
    let clipboard = privateText;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    const job: CaptureJob = {
      id: 'run:chatgpt', runId: 'run', provider: 'chatgpt', tabId: 1, state: 'queued',
      createdAt: 1, attempts: 0, tabUnavailable: true, domMarkdown: 'DOM fallback report', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(clipboard).toBe(privateText);
  });

  it('times out an unresponsive provider copy request and releases the clipboard lock', async () => {
    vi.useFakeTimers();
    const report = 'A sufficiently long provider report proves the clipboard lock was released.';
    let clipboard = 'private clipboard';
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(() => new Promise(() => undefined));
    const job: CaptureJob = {
      id: 'timeout:chatgpt', runId: 'timeout', provider: 'chatgpt', tabId: 301,
      state: 'queued', createdAt: 1, attempts: 0, tabUnavailable: true,
      domMarkdown: report, domCitations: [],
    };

    const timedOut = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(timedOut).resolves.toBeUndefined();

    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = report;
      return { ok: true, copyConfirmed: true };
    });
    const next = coordinatorTestHooks.clipboardCapture(platform, { ...job, id: 'next:chatgpt' });
    await vi.runAllTimersAsync();
    await expect(next).resolves.toMatchObject({ text: report });
  });

  it('accepts a changed clipboard and restores the user snapshot after capture', async () => {
    vi.useFakeTimers();
    const privateText = 'Previously copied private material that should be restored after capture.';
    const report = 'A newly copied provider report with enough content to pass validation.';
    let clipboard = privateText;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => { clipboard = report; });
    const job: CaptureJob = {
      id: 'run:chatgpt', runId: 'run', provider: 'chatgpt', tabId: 1, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: 'A newly rendered provider report with enough content to pass validation.', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ text: report, restored: true });
    expect(clipboard).toBe(privateText);
  });

  it('accepts copy-only capture after focusing an idle provider when DOM extraction is empty', async () => {
    tabsGet.mockResolvedValue({ id: 2, windowId: 1 } as Browser.tabs.Tab);
    vi.useFakeTimers();
    const privateText = 'Previously copied private material that should be restored.';
    const report = 'A complete provider report copied after the extension focused its idle tab.';
    let clipboard = privateText;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = report;
      return { ok: true, copyConfirmed: true };
    });
    const job: CaptureJob = {
      id: 'run:claude', runId: 'run', provider: 'claude', tabId: 2, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: '', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ text: report, restored: true });
    expect(browser.tabs.update).toHaveBeenCalledWith(2, { active: true });
    expect(clipboard).toBe(privateText);
  });

  it('accepts confirmed short copy-only clipboard data and restores the original clipboard', async () => {
    tabsGet.mockResolvedValue({ id: 2, windowId: 1 } as Browser.tabs.Tab);
    vi.useFakeTimers();
    const original = 'Original clipboard material that should not be mistaken for a report.';
    let clipboard = original;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = 'Too short';
      return { ok: true, copyConfirmed: true };
    });
    const job: CaptureJob = {
      id: 'run:claude-short', runId: 'run', provider: 'claude', tabId: 2, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: '', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ text: 'Too short', restored: true });
    expect(clipboard).toBe(original);
  });

  it('rejects unconfirmed short clipboard data without overwriting the changed clipboard', async () => {
    tabsGet.mockResolvedValue({ id: 2, windowId: 1 } as Browser.tabs.Tab);
    vi.useFakeTimers();
    const original = 'Original clipboard material that should be restored after a rejected copy.';
    let clipboard = original;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = 'Too short';
      return { ok: true, copyConfirmed: false };
    });
    const job: CaptureJob = {
      id: 'run:claude-short-rejected', runId: 'run', provider: 'claude', tabId: 2, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: '', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(clipboard).toBe('Too short');
  });

  it('restores a confirmed provider value when validation rejects it', async () => {
    vi.useFakeTimers();
    const original = 'Original clipboard material that should be restored after a rejected copy.';
    let clipboard = original;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = 'A different provider response that does not match the visible report.';
      return { ok: true, copyConfirmed: true };
    });
    const job: CaptureJob = {
      id: 'run:claude-mismatch', runId: 'run', provider: 'claude', tabId: 2, state: 'queued',
      createdAt: 1, attempts: 0,
      domMarkdown: 'The visible provider report has unrelated content and must be used for validation.',
      domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(clipboard).toBe(original);
  });

  it('retains a confirmed provider value after failed validation when clipboard restoration is disabled', async () => {
    vi.useFakeTimers();
    (browser.storage.sync.get as unknown as { mockResolvedValue(value: Record<string, unknown>): void }).mockResolvedValue({
      'settings.general.v1': { restoreClipboard: false },
    });
    const original = 'Original clipboard material that should be replaced by the confirmed provider copy.';
    const providerValue = 'A different confirmed provider response that does not match the visible report.';
    let clipboard = original;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = providerValue;
      return { ok: true, copyConfirmed: true };
    });
    const pending = coordinatorTestHooks.clipboardCapture(platform, {
      id: 'run:claude-no-restore', runId: 'run', provider: 'claude', tabId: 2, state: 'queued',
      createdAt: 1, attempts: 0, tabUnavailable: true,
      domMarkdown: 'The visible provider report has unrelated content and must be used for validation.', domCitations: [],
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(clipboard).toBe(providerValue);
  });

  it('never leaves an internal clipboard sentinel when restoration is disabled', async () => {
    vi.useFakeTimers();
    (browser.storage.sync.get as unknown as { mockResolvedValue(value: Record<string, unknown>): void }).mockResolvedValue({
      'settings.general.v1': { restoreClipboard: false },
    });
    const original = 'Original clipboard material that must survive a provider copy that never arrives.';
    let clipboard = original;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    const pending = coordinatorTestHooks.clipboardCapture(platform, {
      id: 'run:sentinel', runId: 'run', provider: 'chatgpt', tabId: 1, state: 'queued',
      createdAt: 1, attempts: 0, tabUnavailable: true,
      domMarkdown: 'A sufficiently long visible provider response for validation.', domCitations: [],
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(clipboard).toBe(original);
    expect(clipboard).not.toMatch(/^__DRFO_COPY_/);
  });

  it('accepts a fresh provider copy identical to the original clipboard', async () => {
    vi.useFakeTimers();
    const report = 'A complete provider research report with sufficient content for a valid capture.';
    let clipboard = report;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => { clipboard = report; });
    const job: CaptureJob = {
      id: 'review:chatgpt', runId: 'review', provider: 'chatgpt', tabId: 1, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: report, domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ text: report, restored: true });
    expect(platform.sendTabEvent).toHaveBeenCalledTimes(1);
    expect(clipboard).toBe(report);
  });

  it('accepts a fresh copy-only report identical to the original clipboard', async () => {
    tabsGet.mockResolvedValue({ id: 2, windowId: 1 } as Browser.tabs.Tab);
    vi.useFakeTimers();
    const original = 'The original clipboard value is long enough to resemble a provider report.';
    let clipboard = original;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = original;
      return { ok: true, copyConfirmed: true };
    });
    const job: CaptureJob = {
      id: 'review:claude', runId: 'review', provider: 'claude', tabId: 2, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: '', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ text: original, restored: true });
    expect(clipboard).toBe(original);
  });

  it('rejects stale copy-only clipboard data without provider confirmation', async () => {
    vi.useFakeTimers();
    const privateText = 'Previously copied private material that must not become a provider report.';
    let clipboard = privateText;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => {
      clipboard = privateText;
      return { ok: true, copyConfirmed: false };
    });
    const job: CaptureJob = {
      id: 'review:claude', runId: 'review', provider: 'claude', tabId: 2, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: '', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(clipboard).toBe(privateText);
  });

  it('copies a normalized current response without changing provider state', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 44, 'researching') });
    stored.providerRuns.chatgpt!.submittedAt = 1234;
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/current';
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 44, url: 'https://chatgpt.com/c/current' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      return {
        provider: 'chatgpt', pageUrl: 'https://chatgpt.com/c/current',
        activeRunId: stored.id, conversationKey: 'https://chatgpt.com/c/current',
        domMarkdown: 'Current report with [Evidence](https://example.com/source).',
        domCitations: [{
          url: 'https://example.com/source', markerText: 'Evidence', domOrder: 0,
          contextBefore: 'Current report with ', contextAfter: '.',
        }],
      };
    });

    await expect(coordinatorTestHooks.handleRequest(
      { type: 'provider:copy-current', runId: stored.id, provider: 'chatgpt' },
      {} as Browser.runtime.MessageSender,
    )).resolves.toEqual({ ok: true });

    expect(platform.writeClipboard).toHaveBeenCalledWith(expect.stringContaining('Current report with'));
    expect(platform.writeClipboard).toHaveBeenCalledWith(expect.stringContaining('## References'));
    expect(platform.writeClipboard).toHaveBeenCalledWith(expect.not.stringContaining('run_id:'));
    expect(await getRun(stored.id)).toEqual(stored);
  });

  it('serializes Copy current behind capture restoration and emits one References section', async () => {
    vi.useFakeTimers();
    const conversationKey = 'https://chatgpt.com/c/current';
    const copiedReport = 'Current report with [Evidence](https://example.com/source).';
    let clipboard = 'User clipboard before capture.';
    let copyStarted!: () => void;
    let releaseProviderCopy!: () => void;
    const providerCopyStarted = new Promise<void>((resolve) => { copyStarted = resolve; });
    const providerCopyGate = new Promise<void>((resolve) => { releaseProviderCopy = resolve; });
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    tabsGet.mockResolvedValue({ id: 44, url: conversationKey } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      const request = event as { type: string };
      if (request.type === 'capture:copy-now') {
        clipboard = copiedReport;
        copyStarted();
        await providerCopyGate;
        return { ok: true, copyConfirmed: true };
      }
      if (request.type === 'content:ping') return { ok: true };
      return {
        provider: 'chatgpt', pageUrl: conversationKey, activeRunId: 'run', conversationKey,
        domMarkdown: copiedReport,
        domCitations: [{
          url: 'https://example.com/source', markerText: 'Evidence', domOrder: 0,
          contextBefore: 'Current report with ', contextAfter: '.',
        }],
      };
    });
    const capture = coordinatorTestHooks.clipboardCapture(platform, {
      id: 'run:chatgpt', runId: 'run', provider: 'chatgpt', conversationKey, tabId: 44, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: copiedReport, domCitations: [],
    });
    await providerCopyStarted;
    const copyCurrent = coordinatorTestHooks.copyCurrentResponse(44, 'chatgpt', { runId: 'run', conversationKey });
    await Promise.resolve();
    expect(clipboard).toBe(copiedReport);

    releaseProviderCopy();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(capture).resolves.toMatchObject({ text: copiedReport, restored: true });
    await copyCurrent;
    expect(clipboard.match(/^## References$/gm)).toHaveLength(1);
    expect(clipboard).toContain('Current report with');
  });

  it('copies from the run-owned entry tab without a stored key or live content run', async () => {
    const legacy = run({ chatgpt: provider('chatgpt', 45, 'researching') });
    await putRun(legacy);
    tabsGet.mockResolvedValue({ id: 45, url: 'https://chatgpt.com/' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      return {
        provider: 'chatgpt', pageUrl: 'https://chatgpt.com/',
        domMarkdown: 'Current entry-page response.', domCitations: [],
      };
    });
    await expect(coordinatorTestHooks.handleRequest(
      { type: 'provider:copy-current', runId: legacy.id, provider: 'chatgpt' }, {},
    )).resolves.toEqual({ ok: true });
    expect(platform.writeClipboard).toHaveBeenCalledWith('Current entry-page response.\n');
  });

  it('fails closed for a mismatched side-panel Copy current request', async () => {
    const legacy = run({ chatgpt: provider('chatgpt', 45, 'researching') });
    legacy.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/expected';
    await putRun(legacy);
    tabsGet.mockResolvedValue({ id: 45, url: 'https://chatgpt.com/c/other' } as Browser.tabs.Tab);
    await expect(coordinatorTestHooks.handleRequest(
      { type: 'provider:copy-current', runId: legacy.id, provider: 'chatgpt' }, {},
    )).resolves.toMatchObject({ ok: false, code: 'conversation_mismatch' });
    expect(platform.writeClipboard).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong active run', { activeRunId: 'other-run', conversationKey: 'https://chatgpt.com/c/expected', pageUrl: 'https://chatgpt.com/c/expected' }],
    ['wrong snapshot conversation', { activeRunId: 'run', conversationKey: 'https://chatgpt.com/c/expected', pageUrl: 'https://chatgpt.com/c/other' }],
  ])('rejects %s identity before writing Copy current', async (_label, identity) => {
    tabsGet.mockResolvedValue({ id: 46, url: 'https://chatgpt.com/c/expected' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      return { provider: 'chatgpt', ...identity, domMarkdown: 'Current response.', domCitations: [] };
    });
    await expect(coordinatorTestHooks.copyCurrentResponse(46, 'chatgpt', {
      runId: 'run', conversationKey: 'https://chatgpt.com/c/expected',
    })).rejects.toMatchObject({ code: 'conversation_mismatch' });
    expect(platform.writeClipboard).not.toHaveBeenCalled();
  });

  it('preserves current-response transport and snapshot diagnostics', async () => {
    tabsGet.mockResolvedValue({ id: 48, url: 'https://chatgpt.com/c/expected' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      throw new Error('No ChatGPT response is available to copy.');
    });
    await expect(coordinatorTestHooks.copyCurrentResponse(48, 'chatgpt', {
      runId: 'run', conversationKey: 'https://chatgpt.com/c/expected',
    })).rejects.toThrow('No ChatGPT response is available to copy.');

    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      return {
        provider: 'chatgpt', pageUrl: 'https://chatgpt.com/c/expected',
        activeRunId: 'run', conversationKey: 'https://chatgpt.com/c/expected',
        domMarkdown: 'Current response.',
        domCitations: [{ url: 'not a URL', domOrder: 0, contextBefore: '', contextAfter: '' }],
      };
    });
    await expect(coordinatorTestHooks.copyCurrentResponse(48, 'chatgpt', {
      runId: 'run', conversationKey: 'https://chatgpt.com/c/expected',
    })).rejects.toThrow('Provider returned invalid citation data.');
  });

  it('rechecks the tab conversation after snapshot processing and before clipboard write', async () => {
    tabsGet
      .mockResolvedValueOnce({ id: 47, url: 'https://chatgpt.com/c/expected' } as Browser.tabs.Tab)
      .mockResolvedValueOnce({ id: 47, url: 'https://chatgpt.com/c/other' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      return {
        provider: 'chatgpt', pageUrl: 'https://chatgpt.com/c/expected',
        activeRunId: 'run', conversationKey: 'https://chatgpt.com/c/expected',
        domMarkdown: 'Current response.', domCitations: [],
      };
    });
    await expect(coordinatorTestHooks.copyCurrentResponse(47, 'chatgpt', {
      runId: 'run', conversationKey: 'https://chatgpt.com/c/expected',
    })).rejects.toMatchObject({ code: 'conversation_mismatch' });
    expect(platform.writeClipboard).not.toHaveBeenCalled();
  });

  it('registers and handles the provider-page Copy current context menu', async () => {
    tabsGet.mockResolvedValue({ id: 55, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      return {
        provider: 'gemini', pageUrl: 'https://gemini.google.com/app',
        domMarkdown: 'Current Gemini response.', domCitations: [],
      };
    });

    await coordinatorTestHooks.registerCopyCurrentContextMenu();
    expect(browser.contextMenus.create).toHaveBeenCalledWith(expect.objectContaining({
      id: 'copy-current-research-response',
      contexts: ['page', 'frame'],
      documentUrlPatterns: expect.arrayContaining(['https://gemini.google.com/*',
        'https://connector-id-dfbccc248e43b6fe7d187129e21b5ec8.web-sandbox.oaiusercontent.com/*']),
    }));

    await coordinatorTestHooks.handleCopyCurrentContextMenu(
      { menuItemId: 'copy-current-research-response' } as Browser.contextMenus.OnClickData,
      { id: 55, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab,
    );
    expect(platform.writeClipboard).toHaveBeenCalledWith('Current Gemini response.\n');
    expect(platform.notify).toHaveBeenCalledWith(
      'copy-current:55', 'Gemini response copied', 'The current normalized response is on your clipboard.',
    );
  });

  it('serializes repeated context-menu registration so no duplicate remains', async () => {
    const calls: string[] = [];
    let releaseFirst!: () => void;
    const firstRemoval = new Promise<void>((resolve) => { releaseFirst = resolve; });
    vi.mocked(browser.contextMenus.remove).mockImplementation(async (id) => {
      calls.push(`remove:${id}`);
      if (calls.length === 1) await firstRemoval;
    });
    vi.mocked(browser.contextMenus.create).mockImplementation(({ id }) => { calls.push(`create:${id}`); return 1; });

    const first = coordinatorTestHooks.registerCopyCurrentContextMenu();
    const second = coordinatorTestHooks.registerCopyCurrentContextMenu();
    await vi.waitFor(() => expect(calls).toEqual(['remove:copy-current-research-response']));
    releaseFirst();
    await Promise.all([first, second]);
    const registration = ['remove:copy-current-research-response', 'create:copy-current-research-response',
      'remove:download-current-research-response', 'create:download-current-research-response'];
    expect(calls).toEqual([...registration, ...registration]);
  });

  it('notifies when a context-menu current-response copy fails', async () => {
    tabsGet.mockResolvedValue({ id: 56, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      throw new Error('No Gemini response is available to copy.');
    });

    await coordinatorTestHooks.handleCopyCurrentContextMenu(
      { menuItemId: 'copy-current-research-response' } as Browser.contextMenus.OnClickData,
      { id: 56, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab,
    );
    expect(platform.notify).toHaveBeenCalledWith(
      'copy-current:56', 'Could not copy current response', 'No Gemini response is available to copy.',
    );
  });

  it('does not report copy failure when only the success notification fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    tabsGet.mockResolvedValue({ id: 57, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:ping') return { ok: true };
      return { provider: 'gemini', pageUrl: 'https://gemini.google.com/app', domMarkdown: 'Current response.', domCitations: [] };
    });
    platform.notify.mockRejectedValue(new Error('Notifications unavailable'));
    await coordinatorTestHooks.handleCopyCurrentContextMenu(
      { menuItemId: 'copy-current-research-response' } as Browser.contextMenus.OnClickData,
      { id: 57, url: 'https://gemini.google.com/app' } as Browser.tabs.Tab,
    );
    expect(platform.writeClipboard).toHaveBeenCalledWith('Current response.\n');
    expect(platform.notify).toHaveBeenCalledTimes(1);
    expect(platform.notify).not.toHaveBeenCalledWith(expect.anything(), 'Could not copy current response', expect.anything());
  });

  it.each([false, true])('reports durable capture acceptance as %s when resuming capturing', async (accepted) => {
    const stored = run({ chatgpt: provider('chatgpt', 930, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    if (accepted) await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 930, state: 'queued',
      createdAt: Date.now(), attempts: 0, domMarkdown: 'A complete durable report available for recovery after a reload.', domCitations: [],
    });
    await coordinatorTestHooks.handleRequest(
      { type: 'content:hello', provider: 'chatgpt', url: 'https://chatgpt.com/c/1' },
      { tab: { id: 930 } } as Browser.runtime.MessageSender,
    );
    await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(930, expect.objectContaining({
      status: 'capturing', resumeOnly: true, captureAccepted: accepted,
    })));
    await deleteJob(id);
    stored.providerRuns.chatgpt!.status = 'complete';
    stored.status = 'complete';
    await putRun(stored);
  });

  it('retains a leased job when capture delivery is retried after a lost acknowledgement', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 931, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    const job: CaptureJob = {
      id, runId: stored.id, provider: 'chatgpt', tabId: 931, state: 'leased', leasedAt: Date.now(),
      createdAt: Date.now(), attempts: 2, domMarkdown: 'The original complete research report already accepted into the durable queue.', domCitations: [],
    };
    await putRun(stored);
    await putJob(job);
    await expect(coordinatorTestHooks.handleRequest({
      type: 'content:capture', runId: stored.id, provider: 'chatgpt', domMarkdown: 'Changed page', domCitations: [],
    }, contentSender(931))).resolves.toMatchObject({ ok: true, providerState: { status: 'capturing' } });
    expect(await getJob(id)).toEqual(job);
    await coordinatorTestHooks.processCaptureQueue();
    await deleteJob(id);
    stored.providerRuns.chatgpt!.status = 'complete';
    stored.status = 'complete';
    await putRun(stored);
  });

  it('repairs an existing malformed lease atomically while accepting capture', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9311, 'researching') });
    const id = `${stored.id}:chatgpt`;
    const retained = 'The original complete research report remains durable after a malformed lease is repaired.';
    const legacy = {
      id, runId: stored.id, provider: 'chatgpt', tabId: 9311, state: 'leased',
      createdAt: Date.now(), attempts: 1, domMarkdown: retained, domCitations: [],
      conversationKey: 'https://chatgpt.com/c/retained',
    } as CaptureJob;
    const incoming: CaptureJob = {
      ...legacy, state: 'queued', domMarkdown: 'A later delivery must not replace the retained report.',
    };
    try {
      await putRun(stored);
      await putLegacyJob(legacy);
      await acceptCaptureJob(incoming, (current) => {
        current!.providerRuns.chatgpt!.status = 'capturing';
        return current!;
      });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('capturing');
      expect(await getJob(id)).toMatchObject({
        state: 'queued', domMarkdown: retained, conversationKey: legacy.conversationKey,
      });
    } finally { await deleteJob(id); }
  });

  it('replaces an irreparably malformed existing job when it has no retained report', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9312, 'researching') });
    const id = `${stored.id}:chatgpt`;
    const incoming: CaptureJob = {
      id, runId: stored.id, provider: 'chatgpt', tabId: 9312, state: 'queued',
      createdAt: Date.now(), attempts: 0, domMarkdown: 'A new valid report.', domCitations: [],
    };
    try {
      await putRun(stored);
      await putLegacyJob({ ...incoming, state: 'leased', domMarkdown: 42 as unknown as string });
      await expect(acceptCaptureJob(incoming, (current) => {
        current!.providerRuns.chatgpt!.status = 'capturing';
        return current!;
      })).resolves.toBeDefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('capturing');
      expect(await getJob(id)).toEqual(incoming);
    } finally { await deleteJob(id); }
  });

  it('blocks a new capture until an untrusted retained report is copied or discarded', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9313, 'researching') });
    const id = `${stored.id}:chatgpt`;
    const retained = 'The retained report must remain available for manual review before accepting another capture.';
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 9313, state: 'queued',
        createdAt: Date.now(), attempts: 0, domMarkdown: retained, domCitations: [],
      });
      await expect(coordinatorTestHooks.handleRequest({
        type: 'content:capture', runId: stored.id, provider: 'chatgpt',
        domMarkdown: 'An untrusted sender report.', domCitations: [],
      }, contentSender(9999))).resolves.toMatchObject({ ok: false, code: 'conversation_mismatch' });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
      await expect(coordinatorTestHooks.handleRequest({
        type: 'content:capture', runId: stored.id, provider: 'chatgpt',
        domMarkdown: 'A newer verified report.', domCitations: [],
      }, contentSender(9313))).resolves.toMatchObject({ ok: false, code: 'capture_review_required' });
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'researching', captureReviewPending: true,
      });

      platform.sendTabEvent.mockClear();
      tabsGet.mockResolvedValue({ id: 9313, url: 'https://chatgpt.com/c/review' } as Browser.tabs.Tab);
      const originalGet = IDBObjectStore.prototype.get;
      let fullJobReads = 0;
      const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
        if (this.name === 'jobs' && key === id) fullJobReads += 1;
        return originalGet.call(this, key);
      });
      try {
        await coordinatorTestHooks.reconcileRuns();
        await coordinatorTestHooks.reconcileRuns();
      } finally { getSpy.mockRestore(); }
      expect(fullJobReads).toBe(2);
      expect(platform.sendTabEvent).not.toHaveBeenCalledWith(9313, expect.objectContaining({
        type: 'content:start', runId: stored.id,
      }));

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:copy-retained-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      expect(platform.writeClipboard).toHaveBeenCalledWith(retained);

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toMatchObject({ ok: true });
      expect(await getJob(id)).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
      expect(platform.sendTabEvent).toHaveBeenCalledWith(9313, expect.objectContaining({
        type: 'content:start', runId: stored.id, resumeOnly: true,
      }));
    } finally { await deleteJob(id); }
  });

  it('returns run_not_found before retained-job review when capture ownership is missing', async () => {
    const runId = crypto.randomUUID();
    const id = `${runId}:chatgpt`;
    try {
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 9314,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A malformed retained report must not mask the missing owning run.', domCitations: [],
      });
      await expect(coordinatorTestHooks.handleRequest({
        type: 'content:capture', runId, provider: 'chatgpt',
        domMarkdown: 'A newly delivered report.', domCitations: [],
      }, contentSender(9314))).resolves.toMatchObject({ ok: false, code: 'run_not_found' });
    } finally { await deleteJob(id); }
  });

  it('returns run_not_found before retained-job review when the provider is missing', async () => {
    const stored = run({ claude: provider('claude', 93141, 'researching') });
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 9314,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A malformed retained report must not mask the missing provider record.', domCitations: [],
      });
      await expect(coordinatorTestHooks.handleRequest({
        type: 'content:capture', runId: stored.id, provider: 'chatgpt',
        domMarkdown: 'A newly delivered report.', domCitations: [],
      }, contentSender(9314))).resolves.toMatchObject({ ok: false, code: 'run_not_found' });
    } finally { await deleteJob(id); }
  });

  it('returns run_not_found after atomically checking whether a retained job can be orphaned', async () => {
    const runId = crypto.randomUUID();
    const id = `${runId}:chatgpt`;
    try {
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 93142,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'A malformed retained report must not mask a missing Retry owner.', domCitations: [],
      });
      const originalGet = IDBObjectStore.prototype.get;
      let jobReads = 0;
      const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
        if (this.name === 'jobs' && key === id) jobReads += 1;
        return originalGet.call(this, key);
      });
      try {
        await expect(coordinatorTestHooks.handleRequest({
          type: 'provider:retry-capture', runId, provider: 'chatgpt',
        }, {})).resolves.toMatchObject({ ok: false, code: 'run_not_found' });
      } finally { getSpy.mockRestore(); }
      expect(jobReads).toBe(1);
      expect(await getRawJob(id)).toBeDefined();
    } finally { await deleteJob(id); }
  });

  it('orphans a valid retained job when Retry discovers its run is missing', async () => {
    const runId = crypto.randomUUID();
    const id = `${runId}:chatgpt`;
    try {
      await putJob({
        id, runId, provider: 'chatgpt', tabId: 93143,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'A valid retained report remains recoverable after its owning run disappears.', domCitations: [],
      });

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:retry-capture', runId, provider: 'chatgpt',
      }, {})).resolves.toMatchObject({ ok: false, code: 'run_not_found' });

      expect(await getJob(id)).toMatchObject({
        state: 'orphaned', orphanedAt: expect.any(Number), leasedAt: undefined, leaseToken: undefined,
      });
    } finally { await deleteJob(id); }
  });

  it('clears stale review state during reconciliation instead of through Discard', async () => {
    const chatgpt = provider('chatgpt', 9315, 'failed');
    chatgpt.captureRecoveryPending = true;
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    await putRun(stored);

    await coordinatorTestHooks.reconcileRuns();
    const updated = (await getRun(stored.id))!.providerRuns.chatgpt!;
    expect(updated.captureReviewPending).toBeUndefined();
    expect(updated.captureRecoveryPending).toBeUndefined();
    await expect(coordinatorTestHooks.handleRequest({
      type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
    }, {})).resolves.toEqual({ ok: true });
  });

  it('revalidates a stale Discard action and cleans up a newly queued unusable job', async () => {
    const chatgpt = provider('chatgpt', 93151, 'researching');
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 93151,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A malformed retained report shown for review before capture resumes.', domCitations: [],
      });
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      const capturing = (await getRun(stored.id))!;
      capturing.providerRuns.chatgpt!.status = 'capturing';
      await putRun(capturing);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 93151,
        state: 'queued', createdAt: Date.now(), attempts: 0, domMarkdown: 'Short', domCitations: [],
      });

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      expect(await getRawJob(id)).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('capturing');
    } finally { await deleteJob(id); }
  });

  it('protects a saved capture from stale Discard state and links it during normalization', async () => {
    const chatgpt = provider('chatgpt', 93152, 'failed');
    chatgpt.statusDetail = CAPTURE_STORAGE_FAILURE_DETAIL;
    chatgpt.captureRecoveryPending = true;
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 93152,
        state: 'paused', createdAt: Date.now(), attempts: 3,
        domMarkdown: 'A malformed retained fallback must not hide the already saved capture.', domCitations: [],
      });
      await putCapture(id, {
        rawMarkdown: 'A saved report awaiting linkage.', normalizedMarkdown: 'A saved report awaiting linkage.', citations: [],
        captureMethod: 'copy_only', unplacedCitationCount: 0, capturedAt: Date.now(), urlsResolved: 0, urlsUnresolved: 0,
      });

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'complete', captureId: id,
      });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureRecoveryPending).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
      expect(await getRawJob(id)).toBeUndefined();
    } finally { await deleteJob(id); }
  });

  it('links a saved capture during review reconciliation without restarting content', async () => {
    const chatgpt = provider('chatgpt', 93153, 'researching');
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 93153,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A malformed blocker remains beside a capture that is already durable.', domCitations: [],
      });
      await putCapture(id, {
        rawMarkdown: 'Persisted review report', normalizedMarkdown: 'Persisted review report', citations: [],
        captureMethod: 'copy_only', unplacedCitationCount: 0, capturedAt: Date.now(), urlsResolved: 0, urlsUnresolved: 0,
      });

      await coordinatorTestHooks.reconcileRuns();
      await coordinatorTestHooks.waitForCaptureQueueIdle();

      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', captureId: id });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
      expect(await getRawJob(id)).toBeUndefined();
      expect(platform.sendTabEvent).not.toHaveBeenCalledWith(93153, expect.objectContaining({ type: 'content:start' }));
    } finally { await deleteJob(id); }
  });

  it('revalidates stale Discard state and processes a usable normalized job', async () => {
    const chatgpt = provider('chatgpt', 9316, 'researching');
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 9316,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A usable normalized report must remain protected from the review discard action.', domCitations: [],
      });
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      expect(await getJob(id)).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
    } finally { await deleteJob(id); }
  });

  it('serializes Discard behind both capture and run locks', async () => {
    const chatgpt = provider('chatgpt', 9317, 'researching');
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    let releaseCapture!: () => void;
    let releaseRun!: () => void;
    const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
    const runGate = new Promise<void>((resolve) => { releaseRun = resolve; });
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 9317,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A blocked report whose review state must not race with concurrent run mutations.', domCitations: [],
      });
      let runHeld = false;
      let captureHeld = false;
      const heldRun = coordinatorTestHooks.withRunLock(stored.id, async () => {
        const concurrent = (await getRun(stored.id))!;
        runHeld = true;
        await runGate;
        concurrent.providerRuns.chatgpt!.statusDetail = 'Concurrent run mutation completed.';
        await putRun(concurrent);
      });
      const heldCapture = coordinatorTestHooks.serializeCapture(id, async () => { captureHeld = true; await captureGate; });
      await vi.waitFor(() => {
        expect(runHeld).toBe(true);
        expect(captureHeld).toBe(true);
      });
      let settled = false;
      const discard = coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {}).then((response) => { settled = true; return response; });
      await Promise.resolve();
      expect(settled).toBe(false);
      releaseCapture();
      await heldCapture;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      const database = await openDB('deep-research-fan-out', 4);
      expect(await database.get('jobs', id)).toBeDefined();
      database.close();
      releaseRun();
      await heldRun;
      await expect(discard).resolves.toEqual({ ok: true });
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
    } finally {
      releaseCapture?.();
      releaseRun?.();
      await deleteJob(id);
    }
  });

  it('restores capturing before accepting a duplicate delivery for an existing job', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 932, 'researching') });
    const id = `${stored.id}:chatgpt`;
    const job: CaptureJob = {
      id, runId: stored.id, provider: 'chatgpt', tabId: 932, state: 'leased', leasedAt: Date.now(),
      createdAt: Date.now(), attempts: 2, domMarkdown: 'The original durable report must not be replaced by a retried delivery.', domCitations: [],
    };
    await putRun(stored);
    await putJob(job);
    await expect(coordinatorTestHooks.handleRequest({
      type: 'content:capture', runId: stored.id, provider: 'chatgpt', domMarkdown: 'Changed page', domCitations: [],
    }, contentSender(932))).resolves.toMatchObject({ ok: true, providerState: { status: 'capturing' } });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('capturing');
    expect(await getJob(id)).toEqual(job);
    await deleteJob(id);
    stored.providerRuns.chatgpt!.status = 'complete';
    stored.status = 'complete';
    await putRun(stored);
  });

  it('rejects unrelated clipboard text copied concurrently with provider capture', async () => {
    vi.useFakeTimers();
    const original = 'The original clipboard value that should survive the failed capture.';
    const unrelated = 'Different private text copied by the user while capture was attempted.';
    let clipboard = original;
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async () => { clipboard = unrelated; });
    const job: CaptureJob = {
      id: 'run:chatgpt', runId: 'run', provider: 'chatgpt', tabId: 1, state: 'queued',
      createdAt: 1, attempts: 0, tabUnavailable: true,
      domMarkdown: 'A provider report about a completely separate research topic.', domCitations: [],
    };
    const pending = coordinatorTestHooks.clipboardCapture(platform, job);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(clipboard).toBe(unrelated);
  });

  it('finishes a queued report from DOM after its provider tab closes', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 912, 'capturing') });
    await putRun(stored);
    await putJob({
      id: `${stored.id}:chatgpt`, runId: stored.id, provider: 'chatgpt', tabId: 912,
      state: 'queued', createdAt: Date.now(), attempts: 0,
      domMarkdown: 'A complete DOM report that remains usable after its tab closes.', domCitations: [],
    });
    await coordinatorTestHooks.interruptRemovedTab(912);
    await coordinatorTestHooks.waitForCaptureQueueIdle();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', degraded: true });
    expect(await getCapture(`${stored.id}:chatgpt`)).toMatchObject({ captureMethod: 'dom_only' });
  });

  it('finishes a retained report with a missing lease timestamp after its tab closes', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9121, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    const report = 'A complete original DOM report survives a missing lease timestamp and tab closure.';
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 9121,
        state: 'leased', createdAt: Date.now(), attempts: 1,
        domMarkdown: report, domCitations: [],
      });
      await coordinatorTestHooks.interruptRemovedTab(9121);
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', captureId: id });
      expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only', rawMarkdown: report });
      expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/chatgpt.md`, expect.stringContaining(report));
      expect(await getJob(id)).toBeUndefined();
    } finally { await deleteJob(id); }
  });

  it('links a capture persisted before an exhausted job could update the run', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 913, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putCapture(id, {
      rawMarkdown: 'Persisted report', normalizedMarkdown: 'Persisted report', citations: [],
      captureMethod: 'copy_only', unplacedCitationCount: 0, capturedAt: Date.now(), urlsResolved: 0, urlsUnresolved: 0,
    });
    await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 913, state: 'queued',
      createdAt: Date.now(), attempts: MAX_CAPTURE_ATTEMPTS, domMarkdown: 'A durable DOM fallback report.', domCitations: [],
    });
    await coordinatorTestHooks.processCaptureQueue();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', captureId: id });
    expect(await nextCaptureJob()).toBeUndefined();
  });

  it('does not redownload when idempotently relinking the same completed capture', async () => {
    const chatgpt = provider('chatgpt', 920, 'complete');
    const stored = run({ chatgpt }, 'complete');
    const id = `${stored.id}:chatgpt`;
    stored.completedAt = 123;
    chatgpt.captureId = id;
    chatgpt.saveReceipt = {
      destination: 'downloads', requestedRelativePath: `${stored.downloadFolder}/chatgpt.md`,
      savedAt: 123, downloadId: 99,
    };
    await putRun(stored);
    await putCapture(id, {
      rawMarkdown: 'Persisted report', normalizedMarkdown: 'Persisted report', citations: [],
      captureMethod: 'copy_only', unplacedCitationCount: 0, capturedAt: 1, urlsResolved: 0, urlsUnresolved: 0,
    });
    await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 920, state: 'queued',
      createdAt: 1, attempts: 1, domMarkdown: 'Persisted report', domCitations: [],
    });
    await coordinatorTestHooks.processCaptureQueue();
    expect(platform.downloadText).not.toHaveBeenCalled();
    expect(platform.notify).not.toHaveBeenCalled();
    expect(await getRun(stored.id)).toMatchObject({
      completedAt: 123,
      providerRuns: { chatgpt: { saveReceipt: { destination: 'downloads', savedAt: 123, downloadId: 99 } } },
    });
  });

  it('leases an existing capture job before retrying a failed link', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 921, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putCapture(id, {
      rawMarkdown: 'Persisted report', normalizedMarkdown: 'Persisted report', citations: [],
      captureMethod: 'copy_only', unplacedCitationCount: 0, capturedAt: 1, urlsResolved: 0, urlsUnresolved: 0,
    });
    await putJob({
      id, runId: stored.id, provider: 'chatgpt', tabId: 921, state: 'queued',
      createdAt: 1, attempts: 1, domMarkdown: 'Persisted report', domCitations: [],
    });
    platform.notify.mockRejectedValueOnce(new Error('Notification failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await coordinatorTestHooks.processCaptureQueue();
    consoleError.mockRestore();
    expect(await nextCaptureJob()).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('complete');
  });

  it('salvages a verified DOM report when citation or trail metadata is malformed', async () => {
    const stored = run({ grok: provider('grok', 922, 'capturing') });
    const id = `${stored.id}:grok`;
    await putRun(stored);
    await putJob({
      id, runId: stored.id, provider: 'grok', tabId: 922, state: 'queued',
      createdAt: 1, attempts: MAX_CAPTURE_ATTEMPTS - 1, tabUnavailable: true,
      domMarkdown: 'A long enough DOM report whose malformed source metadata cannot be normalized.', domCitations: [],
      researchTrail: { searches: null, openedPages: [], warnings: [] } as unknown as NonNullable<CaptureJob['researchTrail']>,
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await coordinatorTestHooks.processCaptureQueue();
    consoleError.mockRestore();
    expect(await nextCaptureJob()).toBeUndefined();
    expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only', rawMarkdown: expect.stringContaining('long enough DOM report') });
    expect((await getRun(stored.id))?.providerRuns.grok?.status).toBe('complete');
  });

  it('keeps reconciled citations if only the research trail is malformed', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9221, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 9221, state: 'queued',
      createdAt: Date.now(), attempts: 0, tabUnavailable: true,
      domMarkdown: 'The final research report cites [source](https://example.test/article) with sufficient context.',
      domCitations: [{ url: 'https://example.test/article', domOrder: 0, contextBefore: 'The final research report cites', contextAfter: 'with sufficient context.' }],
      researchTrail: { searches: null, openedPages: [], warnings: [] } as unknown as NonNullable<CaptureJob['researchTrail']>,
    });
    await coordinatorTestHooks.processCaptureQueue();
    expect(await getCapture(id)).toMatchObject({ citations: [{ url: 'https://example.test/article' }],
      researchTrail: undefined, metadataDegraded: true, urlsResolved: 0 });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', degraded: true });
  });

  it('resets every derived citation field if citation processing fails', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9222, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    await putRun(stored);
    const domMarkdown = 'A verified DOM research report has enough text to survive malformed citation processing.';
    await putJob({ id, runId: stored.id, provider: 'chatgpt', tabId: 9222, state: 'queued',
      createdAt: Date.now(), attempts: 0, tabUnavailable: true, domMarkdown,
      domCitations: [{ url: 'https://example.test/article', domOrder: 0, contextBefore: '', contextAfter: '' },
        null as unknown as CaptureJob['domCitations'][number]],
    });
    await coordinatorTestHooks.processCaptureQueue();
    expect(await getCapture(id)).toMatchObject({ normalizedMarkdown: domMarkdown, captureMethod: 'dom_only',
      citations: [], unplacedCitationCount: 0, urlsResolved: 0, urlsUnresolved: 0, metadataDegraded: true });
  });

  it('processes later queued providers when an earlier one requires DOM fallback', async () => {
    const stored = run({
      chatgpt: provider('chatgpt', 914, 'capturing'),
      claude: provider('claude', 915, 'capturing'),
    });
    await putRun(stored);
    for (const providerId of ['chatgpt', 'claude'] as const) {
      await putJob({
        id: `${stored.id}:${providerId}`, runId: stored.id, provider: providerId,
        tabId: stored.providerRuns[providerId]!.tabId, state: 'queued', createdAt: Date.now(), attempts: 0,
        tabUnavailable: true, domMarkdown: `A sufficiently long ${providerId} DOM report for fallback capture.`, domCitations: [],
      });
    }
    await coordinatorTestHooks.processCaptureQueue();
    expect((await getRun(stored.id))?.providerRuns).toMatchObject({
      chatgpt: { status: 'complete' },
      claude: { status: 'complete' },
    });
  });

  it('marks prior-browser-session work interrupted without restarting provider automation', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 916, 'researching') });
    stored.browserSessionId = 'prior-session';
    await putRun(stored);
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'interrupted',
      statusDetail: 'Browser restarted before completion.',
      saveReceipt: { destination: 'downloads', requestedRelativePath: `${stored.downloadFolder}/FAILED-chatgpt.md` },
    });
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(916, expect.anything());
  });

  it('never stops a reused prior-session tab when Retry completes', async () => {
    const chatgpt = provider('chatgpt', 9163, 'failed');
    chatgpt.statusDetail = CAPTURE_STORAGE_FAILURE_DETAIL;
    chatgpt.captureRecoveryPending = true;
    const stored = run({ chatgpt }, 'complete');
    stored.browserSessionId = 'prior-session';
    stored.completedAt = Date.now();
    const id = `${stored.id}:chatgpt`;
    try {
      await putRun(stored);
      await putJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 9163,
        state: 'paused', createdAt: Date.now(), attempts: 3, tabUnavailable: true,
        domMarkdown: 'A prior-session paused report can finish without stopping a reused tab ID.', domCitations: [],
      });

      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:retry-capture', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toEqual({ ok: true });
      await coordinatorTestHooks.waitForCaptureQueueIdle();

      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', captureId: id });
      expect(platform.sendTabEvent).not.toHaveBeenCalledWith(9163, { type: 'content:stop', runId: stored.id });
    } finally { await deleteJob(id); }
  });

  it('never stops a reused prior-session tab on direct End', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9164, 'researching') });
    stored.browserSessionId = 'prior-session';
    await putRun(stored);

    await expect(coordinatorTestHooks.handleRequest({
      type: 'provider:end', runId: stored.id, provider: 'chatgpt',
    }, {})).resolves.toEqual({ ok: true });

    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('abandoned');
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(9164, { type: 'content:stop', runId: stored.id });
  });

  it('finishes prior-session review work without messaging a reused tab ID', async () => {
    const chatgpt = provider('chatgpt', 9162, 'researching');
    chatgpt.captureReviewPending = true;
    const stored = run({ chatgpt });
    const id = `${stored.id}:chatgpt`;
    stored.browserSessionId = 'prior-session';
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: 42 as unknown as string, provider: 'chatgpt', tabId: 9162,
        state: 'queued', createdAt: Date.now(), attempts: 0,
        domMarkdown: 'A malformed retained report remains available after the browser restarts.', domCitations: [],
      });

      await coordinatorTestHooks.reconcileRuns();

      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
        status: 'interrupted', captureReviewPending: true,
      });
      expect(await getRawJob(id)).toBeDefined();
      expect(platform.sendTabEvent).not.toHaveBeenCalledWith(9162, expect.anything());

      platform.sendTabEvent.mockClear();
      await expect(coordinatorTestHooks.handleRequest({
        type: 'provider:discard-blocked-job', runId: stored.id, provider: 'chatgpt',
      }, {})).resolves.toMatchObject({ ok: true });
      expect(await getRawJob(id)).toBeUndefined();
      expect((await getRun(stored.id))?.providerRuns.chatgpt?.captureReviewPending).toBeUndefined();
      expect(platform.sendTabEvent).not.toHaveBeenCalledWith(9162, expect.anything());
    } finally { await deleteJob(id); }
  });

  it('restores a retained report with a malformed lease after browser restart', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 9161, 'capturing') });
    const id = `${stored.id}:chatgpt`;
    const report = 'A complete DOM report remains available for fallback capture after a browser restart.';
    stored.browserSessionId = 'prior-session';
    try {
      await putRun(stored);
      await putLegacyJob({
        id, runId: stored.id, provider: 'chatgpt', tabId: 9161,
        state: 'leased', createdAt: Date.now(), attempts: 1,
        domMarkdown: report, domCitations: [],
      });
      await coordinatorTestHooks.reconcileRuns();
      await coordinatorTestHooks.waitForCaptureQueueIdle();
      expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', captureId: id });
      expect(await getCapture(id)).toMatchObject({ captureMethod: 'dom_only', rawMarkdown: report });
      expect(platform.downloadText).toHaveBeenCalledWith(`${stored.downloadFolder}/chatgpt.md`, expect.stringContaining(report));
      expect(await getJob(id)).toBeUndefined();
      expect(platform.sendTabEvent).not.toHaveBeenCalledWith(9161, expect.anything());
    } finally { await deleteJob(id); }
  });

  it('links a prior-session persisted capture through the serialized completion path', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 925, 'researching') });
    const id = `${stored.id}:chatgpt`;
    stored.browserSessionId = 'prior-session';
    reportStorage.config = folderConfig();
    await putRun(stored);
    await putCapture(id, {
      rawMarkdown: 'Recovered report', normalizedMarkdown: 'Recovered report', citations: [],
      captureMethod: 'copy_only', unplacedCitationCount: 0, capturedAt: 1, urlsResolved: 0, urlsUnresolved: 0,
    });
    await coordinatorTestHooks.reconcileRuns();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'complete', captureId: id,
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.saveReceipt).toBeUndefined();
    expect(reportStorage.writeUniqueMarkdown).not.toHaveBeenCalled();
    expect(platform.notify).toHaveBeenCalledWith(`complete:${stored.id}:chatgpt`, 'ChatGPT finished', expect.any(String));
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(925, expect.anything());
  });

  it('uses monitor-only resume when a provider content script reloads', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 917, 'researching') });
    await putRun(stored);
    await coordinatorTestHooks.handleRequest(
      { type: 'content:hello', provider: 'chatgpt', url: 'https://chatgpt.com/c/1' },
      { tab: { id: 917 } } as Browser.runtime.MessageSender,
    );
    await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(917, expect.objectContaining({
      type: 'content:start', resumeOnly: true, status: 'researching',
    })));
  });

  it('retries automation when an opening provider content script says hello', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 923, 'opening') });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 923, url: 'https://chatgpt.com/' } as Browser.tabs.Tab);
    await coordinatorTestHooks.handleRequest(
      { type: 'content:hello', provider: 'chatgpt', url: 'https://chatgpt.com/' },
      { tab: { id: 923 } } as Browser.runtime.MessageSender,
    );
    await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(923, expect.objectContaining({
      type: 'content:start', resumeOnly: false, status: 'opening',
    })));
  });

  it('reattaches monitor-only capture using the persisted researching phase during reconciliation', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 919, 'researching') });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 919, url: 'https://chatgpt.com/c/1' } as Browser.tabs.Tab);
    await coordinatorTestHooks.reconcileRuns();
    expect(platform.sendTabEvent).toHaveBeenCalledWith(919, expect.objectContaining({
      type: 'content:start', resumeOnly: true, status: 'researching',
    }));
  });

  it('does not send a stale resume after the provider becomes terminal during reconciliation', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 924, 'researching') });
    await putRun(stored);
    tabsGet.mockImplementation(async () => {
      await coordinatorTestHooks.mutateStoredRun(stored.id, (current) => {
        current.providerRuns.chatgpt!.status = 'complete';
        current.providerRuns.chatgpt!.completedAt = 1;
        current.status = 'complete';
        current.completedAt = 1;
      });
      return { id: 924, url: 'https://chatgpt.com/c/1' } as Browser.tabs.Tab;
    });
    await coordinatorTestHooks.reconcileRuns();
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(924, expect.objectContaining({ type: 'content:start' }));
  });

  it('returns a terminal error code when an ended provider retries capture delivery', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 918, 'abandoned') }, 'complete');
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest({
      type: 'content:capture', runId: stored.id, provider: 'chatgpt',
      domMarkdown: 'A report that arrived after the provider was ended.', domCitations: [],
    }, contentSender(918))).resolves.toMatchObject({
      ok: false, code: 'provider_terminal',
    });
  });
});

describe('durable acceptance and state recovery regressions', () => {
  function captureRequest(stored: Run) {
    return {type:'content:capture',runId:stored.id,provider:'chatgpt',domMarkdown:'A complete research report with sufficient meaningful evidence for persistence.',domCitations:[]} as const;
  }
  function jobFor(stored: Run): CaptureJob {
    return {...captureRequest(stored),id:`${stored.id}:chatgpt`,tabId:1,state:'queued',createdAt:Date.now(),attempts:0,domCitations:[]};
  }
  it('accepts automatic capture from the exact run-owned entry tab without a conversation key', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest(
      {...captureRequest(stored), domCitations: []}, contentSender(),
    )).resolves.toMatchObject({ok:true,providerState:{status:'capturing',conversationKey:undefined}});
    await vi.waitFor(async () => expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined());
  });
  it.each([
    ['wrong tab', contentSender(2)],
    ['wrong origin', contentSender(1, 'https://example.com/')],
    ['unsupported provider path', contentSender(1, 'https://chatgpt.com/share/123')],
  ])('rejects content state from the %s', async (_label, sender) => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',
    },sender)).resolves.toMatchObject({ok:false,code:'conversation_mismatch'});
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.conversationKey).toBeUndefined();
  });
  it('lazily normalizes compatible stored and reported legacy conversation keys', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/bound/?model=research#sources';
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',
      conversationKey:'https://chatgpt.com/c/bound?model=fast#answer',
    },contentSender(1, 'https://chatgpt.com/c/bound/?temporary=1'))).resolves.toMatchObject({
      ok:true,providerState:{conversationKey:'https://chatgpt.com/c/bound'},
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.conversationKey)
      .toBe('https://chatgpt.com/c/bound');
  });
  it('does not bind an unverified legacy submission to the sender conversation', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'submitting')});
    await putRun(stored);

    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'manual_required',
      reason:'fresh_run_required',detail:'Start a fresh run.',
    },contentSender(1, 'https://chatgpt.com/c/bound'))).resolves.toMatchObject({
      ok:true,providerState:{status:'manual_required',submission:'fresh_run_required',conversationKey:undefined},
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.conversationKey).toBeUndefined();
  });
  it('records a manual Send without asking for input or losing its explanation', async () => {
    const detail = 'Send the pre-filled query manually.';
    const stored = run({ claude: { ...provider('claude', 1, 'manual_required'), submission: 'pending', statusDetail: detail, detachedSetupStatus: 'setting_mode', detachedAt: 1 } });
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest({
      type: 'content:state', runId: stored.id, provider: 'claude', status: 'manual_required', reason: 'submission_attempted',
    }, { ...contentSender(1, ADAPTERS.claude.entryUrl), frameId: 0 })).resolves.toMatchObject({ ok: true, providerState: { submission: 'attempted' } });
    expect(platform.notify).not.toHaveBeenCalled();
    const saved = (await getRun(stored.id))!.providerRuns.claude!;
    expect(saved.statusDetail).toBe(detail);
    // Setup must not resume after a Send.
    expect(saved.detachedSetupStatus).toBeUndefined();
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });
  it('does not resume setup for a returning tab whose query may have been sent', async () => {
    const stored = run({ claude: { ...provider('claude', 1, 'manual_required'), submission: 'attempted', detachedSetupStatus: 'setting_mode', detachedAt: 1 } });
    await putRun(stored);
    await coordinatorTestHooks.handleRequest({ type: 'content:hello', provider: 'claude', url: ADAPTERS.claude.entryUrl }, contentSender(1, ADAPTERS.claude.entryUrl));
    await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(1, expect.objectContaining({
      type: 'content:start', resumeOnly: true, status: 'manual_required', submittedQuery: 'query',
    })));
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });
  it('keeps a timed-out Send manual when the tab returns before the record was acknowledged', async () => {
    const stored = run({ claude: { ...provider('claude', 1, 'manual_required'), submission: 'pending', detachedSetupStatus: 'setting_mode', detachedAt: 1 } });
    await putRun(stored);
    const detour = 'https://claude.ai/settings/account';
    const detail = 'Automatic setup timed out. Check the provider tab before sending.';
    const request = { type: 'content:state', runId: stored.id, provider: 'claude' } as const;
    await expect(coordinatorTestHooks.handleRequest({
      ...request, status: 'manual_required', reason: 'automatic_send_blocked', detail,
    }, contentSender(1, detour))).resolves.toMatchObject({ ok: true, providerState: { submission: 'pending' } });
    await expect(coordinatorTestHooks.handleRequest({
      ...request, status: 'submitting', reason: 'submission_attempted',
    }, { ...contentSender(1, ADAPTERS.claude.entryUrl), frameId: 0 })).resolves.toMatchObject({ ok: false, code: 'invalid_transition' });
    await coordinatorTestHooks.handleRequest({ type: 'content:hello', provider: 'claude', url: ADAPTERS.claude.entryUrl }, contentSender(1, ADAPTERS.claude.entryUrl));
    await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(1, expect.objectContaining({
      type: 'content:start', resumeOnly: true, status: 'manual_required', submission: 'pending',
    })));
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });
  it.each(['entry', 'conversation'] as const)('recovers a pending pre-Send detour on return to a %s page', async (destination) => {
    const stored = run({ claude: { ...provider('claude', 1, 'submitting'), submission: 'pending' } });
    await putRun(stored);
    const detour = 'https://claude.ai/settings/account';
    await expect(coordinatorTestHooks.handleRequest({
      type: 'content:state', runId: stored.id, provider: 'claude', status: 'manual_required', reason: 'provider_navigation',
    }, { ...contentSender(1, detour), frameId: 0 })).resolves.toMatchObject({ ok: true });
    expect((await getRun(stored.id))?.providerRuns.claude?.detachedSetupStatus).toBe('setting_mode');

    const url = destination === 'entry' ? ADAPTERS.claude.entryUrl : 'https://claude.ai/chat/another';
    tabsGet.mockResolvedValue({ id: 1, url } as Browser.tabs.Tab);
    await coordinatorTestHooks.handleRequest({ type: 'content:hello', provider: 'claude', url }, contentSender(1, url));
    expect((await getRun(stored.id))?.providerRuns.claude?.status).toBe(destination === 'entry' ? 'setting_mode' : 'manual_required');
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });

  it('rejects a stale fresh-run report after a Send was recorded', async () => {
    const chat = 'https://claude.ai/chat/ours';
    const stored = run({ claude: { ...provider('claude', 1, 'submitting'), submission: 'pending' } });
    await putRun(stored);
    const input = { type: 'content:state', runId: stored.id, provider: 'claude' } as const;
    await expect(coordinatorTestHooks.handleRequest({
      ...input, status: 'submitting', reason: 'submission_attempted',
    }, { ...contentSender(1, ADAPTERS.claude.entryUrl), frameId: 0 })).resolves.toMatchObject({
      ok: true, providerState: { submission: 'attempted' },
    });
    const reloaded = { ...contentSender(1, chat), frameId: 0 };
    await expect(coordinatorTestHooks.handleRequest({
      ...input, status: 'manual_required', reason: 'fresh_run_required', conversationKey: chat,
    }, reloaded)).resolves.toMatchObject({ ok: false, code: 'invalid_transition', providerState: { submission: 'attempted' } });
    await expect(coordinatorTestHooks.handleRequest({
      ...input, status: 'researching', reason: 'submission_confirmed', conversationKey: chat,
    }, reloaded)).resolves.toMatchObject({ ok: true, providerState: { submission: 'confirmed', conversationKey: chat } });
  });

  it.each(['provider:copy-current', 'provider:download-current'] as const)('rejects a prior-session tab before %s', async (type) => {
    const stored = run({ chatgpt: { ...provider('chatgpt', 47, 'interrupted'), submission: 'attempted' } });
    stored.browserSessionId = 'previous-session';
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 47, url: 'https://chatgpt.com/c/unrelated' } as Browser.tabs.Tab);
    await expect(coordinatorTestHooks.handleRequest({ type, runId: stored.id, provider: 'chatgpt' }, {}))
      .resolves.toMatchObject({ ok: false, code: 'conversation_mismatch' });
    expect(tabsGet).not.toHaveBeenCalled();
    expect(platform.writeClipboard).not.toHaveBeenCalled();
    expect(platform.downloadText).not.toHaveBeenCalled();
  });

  it.each(['provider:copy-current', 'provider:download-current'] as const)('exports the visible chat of an unverified run through %s', async (type) => {
    const chat = 'https://chatgpt.com/c/already-there';
    const stored = run({ chatgpt: { ...provider('chatgpt', 47, 'manual_required'), submission: 'fresh_run_required' } });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 47, url: chat, title: 'Chat' } as Browser.tabs.Tab);
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => ((event as { type: string }).type === 'content:ping' ? { ok: true }
      : { provider: 'chatgpt', pageUrl: chat, activeRunId: stored.id, conversationKey: chat, domMarkdown: 'The visible answer.', domCitations: [] }));
    await expect(coordinatorTestHooks.handleRequest({ type, runId: stored.id, provider: 'chatgpt' }, {}))
      .resolves.toMatchObject({ ok: true });
    if (type === 'provider:copy-current') {
      expect(platform.writeClipboard).toHaveBeenLastCalledWith(expect.stringContaining('The visible answer.'));
    } else {
      expect(platform.downloadText).toHaveBeenLastCalledWith('chatgpt-chat.md', expect.stringContaining('The visible answer.'));
    }
  });

  it('forgets Grok’s Expert query when setup resumes after a detour', async () => {
    const stored = run({ grok: { ...provider('grok', 1, 'setting_mode'), submission: 'pending' } });
    await putRun(stored);
    const input = { type: 'content:state', runId: stored.id, provider: 'grok' } as const;
    const entry = ADAPTERS.grok.entryUrl;
    await coordinatorTestHooks.handleRequest({ ...input, status: 'submitting', grokExpert: true }, { ...contentSender(1, entry), frameId: 0 });
    expect((await getRun(stored.id))?.providerRuns.grok?.submittedQuery).toBe(grokExpertQuery('query'));
    await coordinatorTestHooks.handleRequest({
      ...input, status: 'manual_required', reason: 'provider_navigation',
    }, { ...contentSender(1, 'https://grok.com/settings/account'), frameId: 0 });

    tabsGet.mockResolvedValue({ id: 1, url: entry } as Browser.tabs.Tab);
    await coordinatorTestHooks.handleRequest({ type: 'content:hello', provider: 'grok', url: entry }, contentSender(1, entry));
    // The next pass can choose DeepSearch, so the draft it fills is the plain query again.
    expect((await getRun(stored.id))?.providerRuns.grok).toMatchObject({ status: 'setting_mode', submittedQuery: 'query' });
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });
  it('uses the verified tab conversation when a same-document provider sender still has its entry URL', async () => {
    const stored = run({claude:{...provider('claude',1,'submitting'),submission:'attempted'}});
    await putRun(stored);
    const sender = contentSender(1, 'https://claude.ai/new');
    sender.frameId = 0;
    sender.tab!.url = 'https://claude.ai/chat/current';
    const message = { type: 'content:state', runId: stored.id, provider: 'claude', status: 'researching', reason: 'submission_confirmed' } as const;
    await expect(coordinatorTestHooks.handleRequest({ ...message, conversationKey: 'https://claude.ai/chat/other' }, sender))
      .resolves.toMatchObject({ ok: false, code: 'conversation_mismatch' });
    await expect(coordinatorTestHooks.handleRequest({ ...message, conversationKey: 'https://claude.ai/chat/current' }, sender))
      .resolves.toMatchObject({ ok: true, providerState: { status: 'researching', conversationKey: 'https://claude.ai/chat/current' } });
  });
  it('preserves the bound conversation through recoverable navigation and clears detachment on return', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/bound';
    await putRun(stored);

    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'manual_required',
      reason:'provider_navigation',detail:'Return to the original conversation.',
      conversationKey:'https://chatgpt.com/c/bound',
    },contentSender(1, 'https://chatgpt.com/library'))).resolves.toMatchObject({
      ok:true,providerState:{status:'manual_required',conversationKey:'https://chatgpt.com/c/bound'},
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      conversationKey:'https://chatgpt.com/c/bound',detachedAt:expect.any(Number),
    });

    const returnedAt = Date.now();
    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',
      submittedAt:returnedAt,conversationKey:'https://chatgpt.com/c/bound',
    },contentSender(1, 'https://chatgpt.com/c/bound'))).resolves.toMatchObject({
      ok:true,providerState:{status:'researching',conversationKey:'https://chatgpt.com/c/bound'},
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.detachedAt).toBeUndefined();
  });
  it.each([
    'https://chatgpt.com/',
    'https://chatgpt.com/c/other',
    'https://chatgpt.com/library',
  ])('accepts interruption from the owning provider tab on %s without rebinding', async (url) => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/bound';
    await putRun(stored);

    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'interrupted',
      conversationKey:'https://chatgpt.com/c/bound',
    },contentSender(1, url))).resolves.toMatchObject({
      ok:true,providerState:{status:'interrupted',conversationKey:'https://chatgpt.com/c/bound'},
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.conversationKey)
      .toBe('https://chatgpt.com/c/bound');
  });
  it.each([
    ['another tab', contentSender(2, 'https://chatgpt.com/library')],
    ['another origin', contentSender(1, 'https://example.com/')],
  ])('rejects interruption from %s', async (_label, sender) => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/bound';
    await putRun(stored);

    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'interrupted',
      conversationKey:'https://chatgpt.com/c/bound',
    },sender)).resolves.toMatchObject({ok:false,code:'conversation_mismatch'});
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('researching');
  });
  it('fails closed when a persisted conversation key cannot be normalized', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    stored.providerRuns.chatgpt!.conversationKey = 'legacy-conversation-key';
    await putRun(stored);

    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',
      conversationKey:'https://chatgpt.com/c/current',
    },contentSender(1, 'https://chatgpt.com/c/current'))).resolves.toMatchObject({
      ok:false,code:'conversation_mismatch',
    });
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.conversationKey).toBe('legacy-conversation-key');
  });
  it('persists the first conversation key and rejects later unavailable or different keys', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    const bound = await coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',
      conversationKey:'https://chatgpt.com/c/bound',
    },contentSender(1, 'https://chatgpt.com/c/bound'));
    expect(bound).toMatchObject({ok:true,providerState:{conversationKey:'https://chatgpt.com/c/bound'}});
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.conversationKey).toBe('https://chatgpt.com/c/bound');

    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',
    },contentSender(1, 'https://chatgpt.com/c/bound'))).resolves.toMatchObject({ok:false,code:'conversation_mismatch'});
    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',
      conversationKey:'https://chatgpt.com/c/other',
    },contentSender(1, 'https://chatgpt.com/c/bound'))).resolves.toMatchObject({ok:false,code:'conversation_mismatch'});
  });
  it.each([undefined, 'https://chatgpt.com/c/other'])('rejects automatic capture with mismatched conversation key %s', async (conversationKey) => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    stored.providerRuns.chatgpt!.conversationKey = 'https://chatgpt.com/c/bound';
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest({
      ...captureRequest(stored), conversationKey, domCitations: [],
    },contentSender(1, 'https://chatgpt.com/c/bound'))).resolves.toMatchObject({ok:false,code:'conversation_mismatch'});
    expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined();
    expect((await getRun(stored.id))?.providerRuns.chatgpt?.status).toBe('researching');
  });
  it.each(['setting_mode','submitting','opening'] as const)('rejects capture in %s without leaving a job', async (status) => {
    const stored = run({chatgpt:provider('chatgpt',1,status)});
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest(
      {...captureRequest(stored),domCitations:[]}, contentSender(),
    )).resolves.toMatchObject({ok:false,code:'invalid_transition',providerState:{status}});
    expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined();
    expect((await getRun(stored.id))!.providerRuns.chatgpt!.status).toBe(status);
  });
  it('rejects a malformed run before committing its capture job', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    await expect(acceptCaptureJob(jobFor(stored),(current) => {
      current!.providerRuns.chatgpt!.status='capturing';
      current!.query = (() => undefined) as unknown as string;
      return current!;
    })).rejects.toThrow('malformed research run');
    expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined();
    expect((await getRun(stored.id))!.providerRuns.chatgpt!.status).toBe('researching');
  });
  it('rolls back a capture job when the following run write fails', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    const originalPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'runs' && (value as Run).id === stored.id) {
        throw new DOMException('run write failed', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    });
    try {
      await expect(acceptCaptureJob(jobFor(stored),(current) => {
        current!.providerRuns.chatgpt!.status='capturing';
        return current!;
      })).rejects.toThrow('run write failed');
    } finally { putSpy.mockRestore(); }
    expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined();
    expect((await getRun(stored.id))!.providerRuns.chatgpt!.status).toBe('researching');
  });
  it('rejects a malformed capture payload without changing provider state', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    const job = jobFor(stored);
    job.domMarkdown = (() => undefined) as unknown as string;
    await expect(acceptCaptureJob(job,(current) => {current!.providerRuns.chatgpt!.status='capturing'; return current!;})).rejects.toThrow('malformed capture job');
    expect(await getJob(job.id)).toBeUndefined();
    expect((await getRun(stored.id))!.providerRuns.chatgpt!.status).toBe('researching');
  });
  it('rejects a cloneable malformed lease before committing either record', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    const job = { ...jobFor(stored), state: 'leased', leasedAt: undefined } as CaptureJob;
    await expect(acceptCaptureJob(job,(current) => {
      current!.providerRuns.chatgpt!.status='capturing';
      return current!;
    })).rejects.toThrow('malformed capture job');
    expect(await getJob(job.id)).toBeUndefined();
    expect((await getRun(stored.id))!.providerRuns.chatgpt!.status).toBe('researching');
  });
  it('drops a legacy unaccepted job without failing its setup-phase provider', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'setting_mode')});
    await putRun(stored);
    await putJob(jobFor(stored));
    await coordinatorTestHooks.processCaptureQueue();
    expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined();
    expect((await getRun(stored.id))!.providerRuns.chatgpt!.status).toBe('setting_mode');
  });
  it('reconciles a recoverable legacy job before completing it', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    await putJob({...jobFor(stored),tabUnavailable:true});
    await coordinatorTestHooks.processCaptureQueue();
    expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined();
    expect((await getRun(stored.id))!.providerRuns.chatgpt!.status).toBe('complete');
  });
  it('preserves timeout state per active interval and resets it for genuine resumed research', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    const submittedAt = Date.now()-3600000;
    stored.providerRuns.chatgpt!.submittedAt=submittedAt;
    await putRun(stored);
    const request = {type:'content:state',runId:stored.id,provider:'chatgpt',status:'manual_required',reason:'research_timeout',detail:'Timed out',submittedAt:Date.now()} as const;
    const first = await coordinatorTestHooks.handleRequest(request,contentSender());
    const second = await coordinatorTestHooks.handleRequest(request,contentSender());
    expect(first).toMatchObject({ok:true,providerState:{status:'manual_required',submittedAt,researchTimedOutAt:expect.any(Number)}});
    expect(second).toEqual(first);
    expect(platform.notify).toHaveBeenCalledTimes(1);
    await coordinatorTestHooks.startContent((await getRun(stored.id))!,'chatgpt',true);
    expect(platform.sendTabEvent).toHaveBeenCalledWith(1,expect.objectContaining({type:'content:start',submittedAt,researchTimedOutAt:expect.any(Number)}));
    const resumedAt=Date.now();
    await expect(coordinatorTestHooks.handleRequest({...request,status:'researching',submittedAt:resumedAt,reason:undefined},contentSender()))
      .resolves.toEqual({ok:true,providerState:{status:'researching',submittedAt:resumedAt,researchTimedOutAt:undefined}});
    const nextTimeout = await coordinatorTestHooks.handleRequest({...request,submittedAt:resumedAt},contentSender());
    expect(nextTimeout).toMatchObject({ok:true,providerState:{status:'manual_required',submittedAt:resumedAt,researchTimedOutAt:expect.any(Number)}});
    expect(platform.notify).toHaveBeenCalledTimes(2);
  });
  it('accepts an explicitly fresh research interval while the stored status still says researching', async () => {
    const stored = run({chatgpt:provider('chatgpt',1,'researching')});
    const priorSubmittedAt = Date.now() - 60_000;
    const resumedAt = Date.now();
    stored.providerRuns.chatgpt!.submittedAt = priorSubmittedAt;
    stored.providerRuns.chatgpt!.researchTimedOutAt = Date.now() - 1000;
    await putRun(stored);

    await expect(coordinatorTestHooks.handleRequest({
      type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching',submittedAt:resumedAt,
    },contentSender())).resolves.toEqual({
      ok:true,providerState:{status:'researching',submittedAt:resumedAt,researchTimedOutAt:undefined},
    });
  });
  it('acknowledges a stored state even if notification delivery fails', async () => {
    vi.spyOn(console,'error').mockImplementation(() => undefined);
    const stored=run({chatgpt:provider('chatgpt',1,'researching')});
    await putRun(stored);
    platform.notify.mockRejectedValue(new Error('notifications unavailable'));
    await expect(coordinatorTestHooks.handleRequest(
      {type:'content:state',runId:stored.id,provider:'chatgpt',status:'manual_required'},contentSender(),
    )).resolves.toMatchObject({ok:true,providerState:{status:'manual_required'}});
    vi.restoreAllMocks();
  });
  it('returns a terminal snapshot for stale state reports', async () => {
    const stored=run({chatgpt:provider('chatgpt',1,'complete')},'complete');
    await putRun(stored);
    await expect(coordinatorTestHooks.handleRequest(
      {type:'content:state',runId:stored.id,provider:'chatgpt',status:'researching'},contentSender(),
    )).resolves.toMatchObject({ok:false,code:'provider_terminal',providerState:{status:'complete'}});
  });
  it('does not inject another script when a reachable receiver rejects startup', async () => {
    const stored=run({chatgpt:provider('chatgpt',1,'setting_mode')});
    await putRun(stored);
    const executeScript=vi.fn();
    Object.assign(browser,{scripting:{executeScript}});
    platform.sendTabEvent.mockImplementation(async (_tab,event) => {
      if ((event as {type:string}).type==='content:ping') return {ok:true};
      throw new Error('Invalid application state');
    });
    await coordinatorTestHooks.startContent(stored,'chatgpt');
    expect(executeScript).not.toHaveBeenCalled();
    expect(platform.sendTabEvent).toHaveBeenCalledTimes(2);
  });
  it('injects only after ping establishes that the receiver is missing', async () => {
    const stored=run({chatgpt:provider('chatgpt',1,'opening')});
    await putRun(stored);
    const executeScript=vi.fn(async () => undefined);
    Object.assign(browser,{scripting:{executeScript}});
    platform.sendTabEvent.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.')).mockResolvedValue({ok:true});
    const start=coordinatorTestHooks.startContent(stored,'chatgpt');
    await start;
    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(platform.sendTabEvent).toHaveBeenLastCalledWith(1,expect.objectContaining({type:'content:start'}));
  });
});

describe('front tab turns', () => {
  const userTab = 9999;
  let activeTab: number;
  let activations: number[];

  beforeEach(() => {
    activeTab = userTab;
    activations = [];
    Object.assign(browser.tabs, {
      query: vi.fn(async () => [{ id: activeTab }]),
      update: vi.fn(async (tabId: number) => { activeTab = tabId; activations.push(tabId); }),
    });
    tabsGet.mockImplementation(async (id) => ({
      id, windowId: 1, status: 'complete', url: ADAPTERS[id % 2 ? 'claude' : 'chatgpt'].entryUrl,
    }) as Browser.tabs.Tab);
  });

  const started = () => platform.sendTabEvent.mock.calls
    .filter(([, event]) => (event as { type: string }).type === 'content:start').map(([tabId]) => tabId);
  const hello = (tabId: number, id: ProviderId) => coordinatorTestHooks.handleRequest(
    { type: 'content:hello', provider: id, url: ADAPTERS[id].entryUrl }, contentSender(tabId, ADAPTERS[id].entryUrl),
  );

  it('waits for the provider after a new tab finishes loading about:blank', async () => {
    vi.useFakeTimers();
    tabsGet.mockReset()
      .mockResolvedValueOnce({ id: 700, status: 'complete', url: 'about:blank' } as Browser.tabs.Tab)
      .mockResolvedValueOnce({ id: 700, status: 'loading', url: 'https://chatgpt.com/' } as Browser.tabs.Tab)
      .mockResolvedValue({ id: 700, status: 'complete', url: 'https://chatgpt.com/' } as Browser.tabs.Tab);
    const page = coordinatorTestHooks.waitForProviderPage(700, 'chatgpt');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(page).resolves.toMatchObject({ url: 'https://chatgpt.com/', status: 'complete' });
    expect(tabsGet).toHaveBeenCalledTimes(3);
  });

  it('brings the tab to the front when setup starts from a page load or a sweep, and retries a failed start', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 702, 'opening') });
    await putRun(stored);
    let activeDuringStart: number | undefined;
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      if ((event as { type: string }).type === 'content:start') {
        activeDuringStart = activeTab;
        if (started().length === 1) throw new Error('The message port closed before a response was received.');
      }
      return { ok: true };
    });
    await hello(702, 'chatgpt');
    await vi.waitFor(() => expect(activations).toEqual([702, userTab]));
    expect(activeDuringStart).toBe(702);

    activeDuringStart = undefined;
    await coordinatorTestHooks.reconcileRuns();
    await vi.waitFor(() => expect(started()).toEqual([702, 702]));
    await vi.waitFor(() => expect(activations).toEqual([702, userTab, 702, userTab]));
    expect(activeDuringStart).toBe(702);
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });

  it('moves on when a provider keeps the front tab for too long', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 704, 'opening'), claude: provider('claude', 705, 'opening') });
    await putRun(stored);
    platform.sendTabEvent.mockImplementation(async (tabId, event) => (
      (event as { type: string }).type === 'content:start' && tabId === 704 ? new Promise(() => undefined) : { ok: true }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    void coordinatorTestHooks.launchInForeground(stored, 'chatgpt');
    const second = coordinatorTestHooks.launchInForeground(stored, 'claude');
    // A page load while its launch is waiting must not queue the provider twice.
    void coordinatorTestHooks.launchInForeground(stored, 'claude');
    await vi.waitFor(() => expect(started()).toEqual([704]));
    // ChatGPT gets extra time to put its model back after setup stops.
    await vi.advanceTimersByTimeAsync(54_000);
    expect(started()).toEqual([704]);
    await vi.advanceTimersByTimeAsync(2_000);
    await second;
    expect(started()).toEqual([704, 705]);
    expect(activations).toEqual([704, userTab, 705, userTab]);
    vi.useRealTimers();
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });

  it('does not start content when the provider ping finishes after the foreground deadline', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 704, 'opening'), claude: provider('claude', 705, 'opening') });
    await putRun(stored);
    let finishPing: ((value: unknown) => void) | undefined;
    platform.sendTabEvent.mockImplementation(async (tabId, event) => {
      if (tabId === 704 && (event as { type: string }).type === 'content:ping') {
        return new Promise((resolve) => { finishPing = resolve; });
      }
      return { ok: true };
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const first = coordinatorTestHooks.launchInForeground(stored, 'chatgpt');
    const second = coordinatorTestHooks.launchInForeground(stored, 'claude');
    await vi.waitFor(() => expect(finishPing).toBeDefined());
    await vi.advanceTimersByTimeAsync(56_000);
    await Promise.all([first, second]);
    finishPing?.({ ok: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(started()).toEqual([705]);
    vi.useRealTimers();
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });

  it.each(['', ADAPTERS.chatgpt.entryUrl])('leaves a page while its URL is %j, its status is loading and no script answers', async (url) => {
    platform.sendTabEvent.mockRejectedValueOnce(new Error('Could not establish connection. Receiving end does not exist.'));
    const executeScript = vi.fn();
    Object.assign(browser, { scripting: { executeScript } });
    const stored = run({ chatgpt: provider('chatgpt', 710, 'opening') });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 710, status: 'loading', url } as Browser.tabs.Tab);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const launch = coordinatorTestHooks.launchInForeground(stored, 'chatgpt');
    await vi.waitFor(() => expect(tabsGet).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(9_000);
    vi.useRealTimers();
    await launch;
    expect(started()).toEqual([]);
    expect(executeScript).not.toHaveBeenCalled();
    expect(activations).toEqual([710, userTab]);
    platform.sendTabEvent.mockReset().mockResolvedValue({ ok: true });

    tabsGet.mockResolvedValue({ id: 710, status: 'complete', url: ADAPTERS.chatgpt.entryUrl } as Browser.tabs.Tab);
    await hello(710, 'chatgpt');
    await vi.waitFor(() => expect(started()).toEqual([710]));
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });

  it('starts setup in a page that answers while a subresource keeps it loading', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 712, 'opening') });
    await putRun(stored);
    tabsGet.mockResolvedValue({ id: 712, status: 'loading', url: ADAPTERS.chatgpt.entryUrl } as Browser.tabs.Tab);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const launch = coordinatorTestHooks.launchInForeground(stored, 'chatgpt');
    await vi.waitFor(() => expect(tabsGet).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(9_000);
    vi.useRealTimers();
    await launch;
    expect(started()).toEqual([712]);
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });

  it('keeps Copy available while a focused copy waits for a launch', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 706, 'opening') });
    await putRun(stored);
    let finishLaunch!: (value: unknown) => void;
    let clipboard = '';
    platform.readClipboard.mockImplementation(async () => clipboard);
    platform.writeClipboard.mockImplementation(async (text: string) => { clipboard = text; });
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      const { type } = event as { type: string };
      if (type === 'content:start') return new Promise((resolve) => { finishLaunch = resolve; });
      if (type !== 'capture:copy-now') return { ok: true };
      expect(activeTab).toBe(707);
      clipboard = 'A report that only the provider’s own Copy control can supply.';
      return { ok: true, copyConfirmed: true };
    });
    const launch = coordinatorTestHooks.launchInForeground(stored, 'chatgpt');
    await vi.waitFor(() => expect(started()).toEqual([706]));
    const focusedCopy = coordinatorTestHooks.clipboardCapture(platform, {
      id: 'review:claude', runId: 'review', provider: 'claude', tabId: 707, state: 'queued',
      createdAt: 1, attempts: 0, domMarkdown: '', domCitations: [],
    });
    await vi.waitFor(() => expect(tabsGet).toHaveBeenCalledWith(707));
    await coordinatorTestHooks.withClipboardLock(async () => undefined);
    expect(activations).toEqual([706]);

    finishLaunch({ ok: true });
    await launch;
    await expect(focusedCopy).resolves.toMatchObject({ text: expect.stringContaining('own Copy control') });
    expect(activations).toEqual([706, userTab, 707, userTab]);
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
  });

  it('injects the provider script when something other than it answers the ping', async () => {
    const executeScript = vi.fn(async () => undefined);
    Object.assign(browser, { scripting: { executeScript } });
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => (
      (event as { type: string }).type === 'content:ping' ? undefined : { ok: true }));
    const stored = run({ chatgpt: provider('chatgpt', 708, 'researching') });
    await expect(coordinatorTestHooks.startContent(stored, 'chatgpt', true)).resolves.toBe(true);
    expect(executeScript).toHaveBeenCalledWith({ target: { tabId: 708 }, files: ['/content-scripts/providers.js'] });
  });
});

describe('ChatGPT research cards', () => {
  const chat = 'https://chatgpt.com/c/research';
  const cardUrl = 'https://connector-id-dfbccc248e43b6fe7d187129e21b5ec8.web-sandbox.oaiusercontent.com/?app=skybridge';
  const cardSender = (tabId: number, frameId = 4, url = chat) => ({ ...contentSender(tabId, url), url: cardUrl, frameId });
  const sendMessage = vi.fn(async (_tabId: number, event: { type: string }, { frameId }: { frameId: number }): Promise<unknown> => (
    event.type === 'chatgpt:check-plan-owner' ? 'latest-card' : frameId === 4));
  const report = { type: 'chatgpt:completed-plan-report' as const, title: 'Commuting evidence',
    domMarkdown: 'Protected routes improved travel-time reliability in every city that the study compared.', domCitations: [] };
  const ask = async (type: 'chatgpt:check-plan-start' | 'chatgpt:check-plan-report', sender: ReturnType<typeof cardSender>) => {
    const response = await coordinatorTestHooks.handleRequest({ type }, sender);
    return response.ok ? response.chatgptPlan ?? response.chatgptReport : response.error;
  };

  beforeEach(() => {
    sendMessage.mockClear();
    Object.assign(browser.tabs, { sendMessage });
    tabsGet.mockImplementation(async (id) => ({ id, url: chat, title: 'Commuting' }) as Browser.tabs.Tab);
  });

  it('starts and saves only the latest card after verifying submission', async () => {
    const stored = run({ chatgpt: { ...provider('chatgpt', 801, 'submitting'), submission: 'pending' } });
    await putRun(stored);
    const reportState = (status: 'submitting' | 'researching', reason: 'submission_attempted' | 'submission_confirmed') => (
      coordinatorTestHooks.handleRequest({
        type: 'content:state', runId: stored.id, provider: 'chatgpt', status, reason,
        ...(status === 'researching' ? { conversationKey: chat } : {}),
      }, { ...contentSender(801, status === 'researching' ? chat : ADAPTERS.chatgpt.entryUrl), frameId: 0 })
    );
    await expect(reportState('researching', 'submission_confirmed')).resolves.toMatchObject({ ok: false, code: 'invalid_transition' });
    await expect(reportState('submitting', 'submission_attempted')).resolves.toMatchObject({ providerState: { submission: 'attempted' } });
    await expect(ask('chatgpt:check-plan-start', cardSender(801))).resolves.toBe('waiting');
    await expect(ask('chatgpt:check-plan-report', cardSender(801))).resolves.toBe('waiting');
    await expect(reportState('researching', 'submission_confirmed'))
      .resolves.toMatchObject({ providerState: { submission: 'confirmed', conversationKey: chat } });
    await coordinatorTestHooks.handleRequest({ type: 'content:hello', provider: 'chatgpt', url: chat }, contentSender(801, chat));
    await vi.waitFor(() => expect(platform.sendTabEvent).toHaveBeenCalledWith(801, expect.objectContaining({
      type: 'content:start', resumeOnly: true, submission: 'confirmed', conversationKey: chat,
    })));
    await expect(ask('chatgpt:check-plan-start', cardSender(801, 9))).resolves.toBe('waiting');
    await expect(ask('chatgpt:check-plan-start', cardSender(801))).resolves.toBe('start');
    await expect(ask('chatgpt:check-plan-start', cardSender(801))).resolves.toBe('denied');
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'researching' });

    await expect(coordinatorTestHooks.handleRequest(report, cardSender(801, 9))).resolves.toMatchObject({ chatgptReport: 'waiting' });
    await expect(ask('chatgpt:check-plan-report', cardSender(801))).resolves.toBe('ready');
    await expect(coordinatorTestHooks.handleRequest({ ...report, sourceWarnings: ['One source is missing.'] }, cardSender(801)))
      .resolves.toMatchObject({ chatgptReport: 'accepted' });
    await coordinatorTestHooks.waitForCaptureQueueIdle();
    const saved = (await getRun(stored.id))!.providerRuns.chatgpt!;
    expect(saved).toMatchObject({ status: 'complete', degraded: true });
    expect(await getCapture(saved.captureId)).toMatchObject({ captureMethod: 'dom_only', verifiedDom: true, sourceWarnings: ['One source is missing.'] });
  });

  it('keeps an unrelated chat out of the run after a reload and a sweep', async () => {
    const stored = run({ chatgpt: { ...provider('chatgpt', 809, 'opening'), submission: 'pending' } });
    await putRun(stored);
    const sender = { ...contentSender(809, chat), frameId: 0 };
    await expect(coordinatorTestHooks.handleRequest({
      type: 'content:state', runId: stored.id, provider: 'chatgpt', status: 'manual_required',
      reason: 'fresh_run_required', detail: 'Start a fresh run.', conversationKey: chat,
    }, sender)).resolves.toMatchObject({ providerState: { status: 'manual_required', submission: 'fresh_run_required' } });
    await coordinatorTestHooks.handleRequest({ type: 'content:hello', provider: 'chatgpt', url: chat }, sender);
    await coordinatorTestHooks.reconcileRuns();
    expect(platform.sendTabEvent).not.toHaveBeenCalledWith(809, expect.objectContaining({ type: 'content:start' }));
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({
      status: 'manual_required', statusDetail: 'Start a fresh run.', conversationKey: undefined,
    });
    await expect(ask('chatgpt:check-plan-start', cardSender(809))).resolves.toBe('denied');
    await expect(coordinatorTestHooks.handleRequest({
      type: 'content:capture', provider: 'chatgpt', runId: stored.id, conversationKey: chat,
      domMarkdown: report.domMarkdown, domCitations: [],
    }, sender)).resolves.toMatchObject({ ok: false, code: 'invalid_transition' });
    expect(await getJob(`${stored.id}:chatgpt`)).toBeUndefined();
  });

  it('does not call a complete report from the card degraded', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 802, 'researching') });
    await putRun(stored);
    await coordinatorTestHooks.handleRequest(report, cardSender(802));
    await coordinatorTestHooks.waitForCaptureQueueIdle();
    expect((await getRun(stored.id))?.providerRuns.chatgpt).toMatchObject({ status: 'complete', degraded: false });
  });

  it.each([
    ['setup is still running', { status: 'setting_mode' }],
    ['the query was not sent yet', { status: 'manual_required' }],
    ['the tab is away from its conversation', { status: 'manual_required', submittedAt: 1, detachedAt: 2 }],
  ] as const)('keeps a card waiting while %s', async (_name, state) => {
    await putRun(run({ chatgpt: { ...provider('chatgpt', 803, state.status), ...state } }));
    await expect(ask('chatgpt:check-plan-start', cardSender(803))).resolves.toBe('waiting');
    await expect(ask('chatgpt:check-plan-report', cardSender(803))).resolves.toBe('waiting');
  });

  it('separates a page that is not ready from a run that ended', async () => {
    const stored = run({ chatgpt: provider('chatgpt', 804, 'researching') });
    await putRun(stored);
    await expect(ask('chatgpt:check-plan-report', cardSender(804, 4, 'https://chatgpt.com/'))).resolves.toBe('waiting');
    await expect(ask('chatgpt:check-plan-report', cardSender(9804))).resolves.toBe('denied');
    await coordinatorTestHooks.handleRequest({ type: 'run:end', runId: stored.id }, {});
    await expect(ask('chatgpt:check-plan-report', cardSender(804))).resolves.toBe('denied');
    await expect(ask('chatgpt:check-plan-start', cardSender(804))).resolves.toBe('denied');
  });

  it('exports the card that the page names, after adding a missing card script', async () => {
    const executeScript = vi.fn(async () => undefined);
    Object.assign(browser, { scripting: { executeScript } });
    let read: unknown = { ...report, sourceWarnings: ['One source is missing.'] };
    platform.sendTabEvent.mockImplementation(async (_tabId, event) => {
      const { type } = event as { type: string };
      if (type === 'content:ping') return { ok: true };
      if (type === 'chatgpt:read-plan-report') return read;
      return { provider: 'chatgpt', pageUrl: chat, conversationKey: chat, domMarkdown: '', domCitations: [],
        reportFrame: { token: executeScript.mock.calls.length ? 'latest-card' : undefined } };
    });
    await coordinatorTestHooks.copyCurrentResponse(805, 'chatgpt');
    expect(executeScript).toHaveBeenCalledWith({ target: { tabId: 805, allFrames: true }, files: ['/content-scripts/chatgpt-plan.js'] });
    expect(platform.sendTabEvent).toHaveBeenCalledWith(805, { type: 'chatgpt:read-plan-report', token: 'latest-card' }, true);
    expect(platform.writeClipboard).toHaveBeenLastCalledWith(expect.stringMatching(/Protected routes[^]*One source is missing\./));

    read = null;
    await expect(coordinatorTestHooks.copyCurrentResponse(805, 'chatgpt')).rejects.toThrow('has not finished');
    read = undefined;
    await expect(coordinatorTestHooks.copyCurrentResponse(805, 'chatgpt')).rejects.toThrow('did not respond');
  });
});
