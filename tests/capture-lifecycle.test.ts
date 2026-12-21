// @vitest-environment node
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { coordinatorTestHooks as hooks } from '../src/coordinator';
import { db, commitCaptureJob, getCapture, getJob, getRun, putJob, putRun } from '../src/db';
import { MAX_EVENTS, readDiagnostics, trace } from '../src/diagnostics';
import type { CaptureJob, ProviderId, Run, SaveJob } from '../src/types';

const platform = vi.hoisted(() => ({
  readClipboard: vi.fn<() => Promise<string>>(),
  writeClipboard: vi.fn<(text: string) => Promise<void>>(),
  createBlob: vi.fn<() => Promise<string>>(),
  downloadState: vi.fn<(url: string, id?: number) => Promise<'saved' | 'saving' | 'uncertain' | 'failed' | 'missing'>>(),
  downloadText: vi.fn<(path: string, text: string) => Promise<number>>(),
  notify: vi.fn<(id: string, title: string, text: string) => Promise<void>>(),
  setBadge: vi.fn(async () => undefined),
  sendTabEvent: vi.fn<(tabId: number, event: { type: string }) => Promise<unknown>>(),
}));

vi.mock('../src/platform', () => ({
  createPlatform: () => ({
    ...platform,
    downloadText: async (path: string, text: string, beforeStart: (url: string) => Promise<void>) => {
      let url: string;
      try { url = await platform.createBlob(); }
      catch (error) { return { error }; }
      await beforeStart(url);
      try { return { id: await platform.downloadText(path, text) }; }
      catch (error) { return { error }; }
    },
  }),
  handleOffscreenResponse: () => false,
  sendTabEvent: platform.sendTabEvent,
}));

const getTab = vi.fn<(id: number) => Promise<{id: number; url: string}>>();
const broadcast = vi.fn<(event: { type: string; runs: Run[] }) => Promise<void>>();

beforeEach(() => {
  hooks.resetBrowserSession();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  platform.notify.mockReset().mockResolvedValue(undefined);
  platform.downloadState.mockReset().mockResolvedValue('saved');
  platform.createBlob.mockReset().mockImplementation(async () => 'blob:test/' + crypto.randomUUID());
  platform.downloadText.mockReset().mockResolvedValue(100);
  platform.sendTabEvent.mockReset().mockResolvedValue(undefined);
  platform.readClipboard.mockReset().mockResolvedValue('');
  platform.writeClipboard.mockReset().mockResolvedValue(undefined);
  broadcast.mockReset().mockResolvedValue(undefined);
  getTab.mockReset().mockImplementation(async id => ({ id, url: 'https://chatgpt.com/' }));
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected fetch')));
  vi.stubGlobal('browser', {
    runtime: { sendMessage: broadcast, getManifest: () => ({ version: '0.1.0' }) },
    storage: {
      sync: { get: async () => ({}) },
      session: { get: async () => ({ 'coordinator.browser-session.v1': 'session' }) },
    },
    tabs: { update: vi.fn(async () => undefined), get: getTab, query: async () => [] },
    tabGroups: { update: vi.fn(async () => undefined) },
  });
});

afterEach(async () => {
  await hooks.waitForCaptureQueueIdle();
  vi.restoreAllMocks();
  const db = await openDB('deep-research-fan-out', 4);
  for (const store of ['runs', 'jobs', 'captures', 'redirects', 'saves', 'diagnostics']) await db.clear(store);
  db.close();
  vi.unstubAllGlobals();
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function fixture(tabId: number, provider: ProviderId = 'gemini', citations = 1) {
  const id = crypto.randomUUID();
  const run: Run = {
    id, recordVersion: 2, createdAt: Date.now(), browserSessionId: 'session', windowId: 1,
    status: 'active', query: 'probe', slug: 'probe', reportFolder: id, downloadFolder: 'reports/' + id,
    providerRuns: { [provider]: {
      provider, tabId, status: 'capturing', submittedQuery: 'probe', appendString: '',
      attempts: 0, degraded: false, adapterVersion: 'test',
    } },
  };
  const job: CaptureJob = {
    id: id + ':' + provider, runId: id, tabId, provider, createdAt: tabId,
    state: 'queued', attempts: 0, tabUnavailable: true,
    domMarkdown: 'A complete verified research report is available in the DOM for this test.',
    domCitations: Array.from({ length: citations }, (_, domOrder) => ({
      url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/' + id + '/' + domOrder,
      contextBefore: 'verified', contextAfter: 'research', domOrder,
    })),
  };
  const seed = async () => { await putRun(run); await putJob(job); };
  return { run, job, seed };
}

function rejectWrites(shouldFail: (store: string, value: Run | CaptureJob | SaveJob) => boolean) {
  const original = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    if (shouldFail(this.name, value)) throw new DOMException('storage full', 'QuotaExceededError');
    return original.call(this, value, key);
  });
}

async function startPausedRecovery() {
  const { run, job, seed } = fixture(1);
  job.state = 'paused';
  job.failurePending = true;
  job.attempts = 3;
  await seed();
  const save = gate();
  platform.downloadText.mockImplementationOnce(async () => { await save.wait; return 1; });
  const sweep = hooks.reconcileRuns();
  try {
    await vi.waitFor(() => expect(platform.downloadText).toHaveBeenCalledWith(
      run.downloadFolder + '/FAILED-gemini.md', expect.any(String),
    ));
    return { run, job, save, sweep };
  } catch (error) {
    save.release();
    await sweep;
    throw error;
  }
}

it('keeps a provider retry independent if the previous failure save returns during citation resolution', async () => {
  const { run, save, sweep } = await startPausedRecovery();
  const redirects = gate();
  const lookup = vi.fn(async () => { await redirects.wait; return { url: 'https://canonical.test/' }; });
  vi.stubGlobal('fetch', lookup);
  const notices = () => platform.notify.mock.calls.filter(([id]) => id === 'run:' + run.id);
  try {
    await vi.waitFor(() => expect(notices()).toHaveLength(1));
    const completedAt = (await getRun(run.id))!.completedAt;
    expect(await hooks.handleRequest({ type: 'provider:retry-capture', runId: run.id, provider: 'gemini' }, {}))
      .toEqual({ ok: true });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
    save.release();
    await sweep;
    const current = (await getRun(run.id))!;
    expect(current.providerRuns.gemini).toMatchObject({ status: 'capturing', captureRecoveryInProgress: true });
    expect(current.status).toBe('complete');
    expect(current.completedAt).toBe(completedAt);
    expect(notices()).toHaveLength(1);
    redirects.release();
    await hooks.waitForCaptureQueueIdle();
    expect(notices()).toHaveLength(1);
    expect((await getRun(run.id))!.completedAt).toBe(completedAt);
    expect(platform.notify).toHaveBeenCalledWith('complete:' + run.id + ':gemini', 'Gemini finished', expect.any(String));
  } finally { save.release(); redirects.release(); await sweep; }
});

it('does not repeat a successful download after a failed receipt write in the same sweep', async () => {
  const { run, save, sweep } = await startPausedRecovery();
  let failures = 0;
  rejectWrites((store, value) => {
    if (store !== 'runs' || value.id !== run.id || failures || !(value as Run).providerRuns.gemini?.saveReceipt) return false;
    failures++;
    return true;
  });
  save.release();
  await sweep;
  await hooks.waitForCaptureQueueIdle();
  expect(failures).toBe(1);
  expect((await getRun(run.id))?.providerRuns.gemini?.saveReceipt?.downloadId).toBe(1);
  expect(platform.downloadText.mock.calls.map(([path]) => path)).toEqual([run.downloadFolder + '/FAILED-gemini.md']);
});

it('allows an old failed claim to retry even if a different job breaks reconciliation', async () => {
  const first = fixture(1, 'chatgpt', 0);
  const broken = fixture(2, 'chatgpt', 0);
  const fresh = fixture(3, 'chatgpt', 0);
  await first.seed();
  const firstFault = rejectWrites((store, value) => store === 'jobs' && value.id === first.job.id);
  await hooks.processCaptureQueue();
  firstFault.mockRestore();
  expect(await getJob(first.job.id)).toMatchObject({ state: 'queued' });

  Object.assign(broken.job, { tabUnavailable: false, state: 'leased', leasedAt: Date.now(), leaseToken: 'other-lease' });
  await broken.seed();
  getTab.mockImplementation(async id => {
    if (id === 2) throw new Error('Tab unavailable');
    return { id, url: 'https://chatgpt.com/' };
  });
  let rejected = false;
  rejectWrites((store, value) => {
    if (store !== 'jobs' || value.id !== broken.job.id) return false;
    rejected = true;
    return true;
  });
  await hooks.reconcileRuns();
  expect(rejected).toBe(true);
  await fresh.seed();
  await hooks.processCaptureQueue();
  expect(await getCapture(fresh.job.id)).toBeDefined();
  expect(await getCapture(first.job.id)).toBeDefined();
});

it('attempts a failing retained claim at most once per alarm sweep', async () => {
  const retry = fixture(1, 'chatgpt', 0);
  retry.run.providerRuns.chatgpt!.captureRecoveryInProgress = true;
  await retry.seed();
  const monitor = fixture(2, 'chatgpt', 0);
  monitor.run.providerRuns.chatgpt!.status = 'researching';
  await putRun(monitor.run);
  let attempts = 0;
  rejectWrites((store, value) => {
    if (store !== 'jobs' || value.id !== retry.job.id) return false;
    attempts++;
    return true;
  });
  getTab.mockImplementation(async id => {
    // A pending tab check allows the recovery scan to finish before the final scan.
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('capture.failure'), expect.anything(),
    ));
    return { id, url: 'https://chatgpt.com/' };
  });
  await hooks.reconcileRuns();
  await hooks.waitForCaptureQueueIdle();
  expect(attempts).toBe(1);
});

it('limits live redirect requests to two batches even when a capture is superseded', async () => {
  const first = fixture(1, 'gemini', 7);
  const second = fixture(2, 'gemini', 7);
  await first.seed();
  await second.seed();
  const held = gate();
  let inFlight = 0;
  let peak = 0;
  const lookup = vi.fn(async (url: string, { signal }: {signal: AbortSignal}) => {
    if (signal.aborted) throw signal.reason;
    peak = Math.max(peak, ++inFlight);
    const cancelled = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    await Promise.race([held.wait, cancelled]);
    inFlight--;
    if (signal.aborted) throw signal.reason;
    return { url: url.replace('vertexaisearch.cloud.google.com', 'canonical.test') };
  });
  vi.stubGlobal('fetch', lookup);
  const drain = hooks.processCaptureQueue();
  try {
    await vi.waitFor(() => expect(inFlight).toBe(12));
    const initialLease = (await getJob(first.job.id))!.leaseToken;
    expect(await hooks.handleRequest({ type: 'provider:end', runId: first.run.id, provider: 'gemini' }, {}))
      .toEqual({ ok: true });
    // Wait behind any replacement claim already scheduled by End.
    const afterEnd = await hooks.withCaptureAndRunLock(first.run.id, 'gemini', () => getJob(first.job.id));
    if (afterEnd?.state === 'leased' && afterEnd.leaseToken !== initialLease && inFlight === 12) {
      await vi.waitFor(() => expect(lookup.mock.calls.length).toBeGreaterThanOrEqual(18));
    }
    held.release();
    await drain;
    expect(peak).toBeLessThanOrEqual(12);
  } finally { held.release(); await drain; }
});

it('leaves a running DOM-only lease intact on the next missing-tab sweep', async () => {
  const { job, seed } = fixture(1);
  await seed();
  getTab.mockRejectedValue(new Error('Tab unavailable'));
  const redirect = gate();
  const lookup = vi.fn(async () => { await redirect.wait; return { url: 'https://canonical.test/' }; });
  vi.stubGlobal('fetch', lookup);
  const drain = hooks.processCaptureQueue();
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    const active = (await getJob(job.id))!;
    expect(active.state).toBe('leased');
    await hooks.reconcileRuns();
    expect(await getJob(job.id)).toMatchObject({ state: 'leased', leaseToken: active.leaseToken });
  } finally { redirect.release(); await drain; }
});

it('preserves a clipboard-only capture waiting on another copy when End fails', async () => {
  const { run, job, seed } = fixture(1, 'chatgpt', 0);
  Object.assign(job, { tabUnavailable: false, attempts: 2, domMarkdown: '', copyControlObserved: true });
  await seed();
  const held = gate();
  const busy = hooks.withClipboardLock(() => held.wait);
  let clipboard = 'private clipboard';
  let stopped = false;
  platform.readClipboard.mockImplementation(async () => clipboard);
  platform.writeClipboard.mockImplementation(async text => { clipboard = text; });
  platform.sendTabEvent.mockImplementation(async (_tab, event) => {
    if (event.type === 'content:stop') stopped = true;
    if (event.type !== 'capture:copy-now') return;
    // Mirror the guard in entrypoints/providers.content.ts at the start of capture:copy-now.
    if (stopped) throw new Error('Provider copy request arrived after monitoring stopped.');
    clipboard = 'A verified copy-only report that is available when the page stays active.';
    return { ok: true, copyConfirmed: true };
  });
  const drain = hooks.processCaptureQueue();
  try {
    await vi.waitFor(async () => expect(await getJob(job.id)).toMatchObject({ state: 'leased', attempts: 3 }));
    const fault = rejectWrites((store, value) =>
      store === 'jobs' && value.id === job.id && (value as CaptureJob).state === 'queued');
    expect(await hooks.handleRequest({ type: 'provider:end', runId: run.id, provider: 'chatgpt' }, {}))
      .toMatchObject({ ok: false });
    fault.mockRestore();
    expect.soft(stopped).toBe(false);
    held.release();
    await Promise.all([busy, drain]);
    expect(await getCapture(job.id)).toMatchObject({ captureMethod: 'copy_only' });
    expect(clipboard).toBe('private clipboard');
  } finally { held.release(); await Promise.all([busy, drain]); }
});

it('publishes committed provider state to the panel even while the download is pending', async () => {
  const { run, job, seed } = fixture(1, 'chatgpt', 0);
  await seed();
  const held = gate();
  platform.downloadText.mockImplementationOnce(async () => { await held.wait; return 101; });
  const drain = hooks.processCaptureQueue();
  try {
    await vi.waitFor(() => expect(platform.downloadText).toHaveBeenCalledTimes(1));
    expect(await getCapture(job.id)).toBeDefined();
    await vi.waitFor(() => expect(broadcast.mock.calls.some(([event]) =>
      event.type === 'runs:changed' && event.runs.some(item => item.id === run.id
        && item.providerRuns.chatgpt?.captureId === job.id && item.providerRuns.chatgpt.status === 'complete'),
    )).toBe(true), { timeout: 300 });
  } finally { held.release(); await drain; }
});

it('broadcasts completedAt when a standalone finalization notification rejects', async () => {
  const { run } = fixture(1, 'chatgpt', 0);
  run.status = 'finalizing';
  run.providerRuns.chatgpt!.status = 'failed';
  await putRun(run);
  platform.notify.mockRejectedValue(new Error('Notification unavailable'));
  await hooks.reconcileRuns();
  expect(platform.notify).toHaveBeenCalledWith('run:' + run.id, 'Research complete', expect.any(String));
  expect((await getRun(run.id))?.completedAt).toBeTypeOf('number');
  expect(broadcast.mock.calls.some(([event]) =>
    event.type === 'runs:changed' && event.runs.some(item => item.id === run.id
      && item.status === 'complete' && typeof item.completedAt === 'number'),
  )).toBe(true);

});


async function enqueueReport() {
  const { run, job, seed } = fixture(30, 'chatgpt', 0);
  await seed();
  const capture = {
    rawMarkdown: job.domMarkdown, normalizedMarkdown: job.domMarkdown,
    captureMethod: 'dom_only' as const, capturedAt: 1, citations: [],
    unplacedCitationCount: 0, urlsResolved: 0, urlsUnresolved: 0,
  };
  const commit = () => commitCaptureJob({ id: job.id, runId: run.id, provider: job.provider, capture });
  await commit();
  const [save] = await (await db()).getAll('saves');
  const row = async () => (await getRun(run.id))!.providerRuns.chatgpt!;
  return { run, job, row, save: save!, commit };
}

it('commits a new capture and exactly one save together and resumes it once after restart', async () => {
  const { job, row, commit, save } = await enqueueReport();
  expect(await getJob(job.id)).toBeUndefined();
  expect(save.revision).toBe((await getCapture(job.id))!.revision);
  expect(JSON.stringify(save)).not.toContain(job.domMarkdown);
  await commit();
  expect(await (await db()).count('saves')).toBe(1);
  hooks.resetBrowserSession();
  await Promise.all([hooks.saves.resume(), hooks.saves.resume()]);
  await hooks.saves.idle();
  expect((await row()).delivery).toMatchObject({ state: 'saved', attemptId: save.id });
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
  expect(await (await db()).count('saves')).toBe(0);
});

it('keeps the job and rolls back the report if the queue insert fails', async () => {
  const { run, job, seed } = fixture(30, 'chatgpt', 0);
  await seed();
  const original = IDBObjectStore.prototype.add;
  const fault = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
    if (this.name === 'saves') throw new DOMException('No space', 'QuotaExceededError');
    return original.call(this, value, key);
  });
  await expect(commitCaptureJob({ id: job.id, runId: run.id, provider: job.provider, capture: {
    rawMarkdown: job.domMarkdown, normalizedMarkdown: job.domMarkdown, captureMethod: 'dom_only',
    capturedAt: 1, citations: [], unplacedCitationCount: 0, urlsResolved: 0, urlsUnresolved: 0,
  } })).rejects.toMatchObject({ name: 'QuotaExceededError' });
  fault.mockRestore();
  expect(await getCapture(job.id)).toBeUndefined();
  expect(await getJob(job.id)).toEqual(job);
  expect(await (await db()).count('saves')).toBe(0);
  expect(platform.downloadText).not.toHaveBeenCalled();
});

it('waits for download completion, then verifies the same attempt after restart', async () => {
  const { row, save } = await enqueueReport();
  platform.downloadState.mockResolvedValueOnce('saving');
  await hooks.saves.schedule(save.id);
  expect((await row()).delivery?.state).toBe('saving');
  expect((await row()).saveReceipt).toBeUndefined();
  const pending = await (await db()).get('saves', save.id);
  expect(pending?.downloadId).toBe(100);
  hooks.resetBrowserSession();
  await hooks.saves.resume(100);
  await hooks.saves.idle();
  expect(platform.downloadState).toHaveBeenLastCalledWith(pending!.downloadUrl, 100);
  expect((await row()).delivery?.state).toBe('saved');
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
});

it.each(['confirm', 'dismiss'] as const)('resolves an interrupted directory write once with %s and never replays it', async (action) => {
  const { row, save, run } = await enqueueReport();
  const current = (await getRun(run.id))!;
  current.providerRuns.chatgpt!.delivery!.state = 'saving';
  await putRun(current, [{ ...save, destination: 'directory', actualRelativePath: 'run/chatgpt (1).md' }]);
  await hooks.reconcileRuns();
  expect((await row()).delivery).toMatchObject({ state: 'uncertain', path: 'run/chatgpt (1).md' });
  const request = { type: 'provider:resolve-save' as const, runId: run.id, provider: save.provider, attemptId: save.id, action };
  const responses = await Promise.all([hooks.handleRequest(request, {}), hooks.handleRequest({
    type: 'provider:resolve-save', runId: run.id, provider: save.provider, attemptId: save.id, action: 'copy',
  }, {})]);
  expect(responses.map((r) => r.ok)).toEqual([true, false]);
  hooks.resetBrowserSession();
  await hooks.reconcileRuns();
  expect((await row()).delivery?.state).toBe(action === 'confirm' ? 'confirmed' : 'dismissed');
  expect((await row()).saveReceipt).toBeUndefined();
  expect(platform.notify.mock.calls.filter(([id]) => id.startsWith('file:'))).toHaveLength(1);
  expect(platform.downloadText).not.toHaveBeenCalled();
  expect(platform.setBadge).toHaveBeenLastCalledWith('1', '#475467');
});

it('allows just one extra copy from two panels and preserves a successful receipt on later failure', async () => {
  const { row, save, run } = await enqueueReport();
  platform.downloadState.mockResolvedValueOnce('uncertain');
  await hooks.saves.schedule(save.id);
  const request = { type: 'provider:resolve-save' as const, runId: run.id, provider: save.provider, attemptId: save.id, action: 'copy' as const };
  const results = await Promise.all([hooks.handleRequest(request, {}), hooks.handleRequest(request, {})]);
  expect(results.map((r) => r.ok)).toEqual([true, false]);
  await hooks.saves.idle();
  const saved = await row();
  expect(saved.delivery?.attemptId).not.toBe(save.id);
  expect(saved.saveReceipt?.downloadId).toBe(100);
  expect(platform.downloadText).toHaveBeenCalledTimes(2);
  platform.downloadState.mockResolvedValueOnce('failed');
  await hooks.handleRequest({ type: 'provider:save', runId: run.id, provider: save.provider, attemptId: saved.delivery?.attemptId }, {});
  await hooks.saves.idle();
  expect((await row()).delivery?.state).toBe('failed');
  expect((await row()).saveReceipt).toEqual(saved.saveReceipt);
  expect(await hooks.handleRequest(request, {})).toMatchObject({ ok: false });
  expect(platform.downloadText).toHaveBeenCalledTimes(3);
});

it('delays the first summary for a previously accepted retry, even for a terminal provider', async () => {
  const { run, job, seed } = fixture(853);
  run.providerRuns.gemini!.status = 'abandoned';
  run.providerRuns.gemini!.completedAt = 123;
  run.providerRuns.gemini!.captureRecoveryPending = true;
  job.state = 'paused';
  await seed();
  const gate = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', vi.fn(async () => { await gate.promise; return { url: 'https://canonical.test/' }; }));
  try {
    expect(await hooks.handleRequest({ type: 'provider:retry-capture', runId: run.id, provider: 'gemini' }, {})).toEqual({ ok: true });
    expect(await hooks.maybeFinalize(run.id)).toBe(false);
    expect((await getRun(run.id))!.completedAt).toBeUndefined();
  } finally { gate.resolve(); await hooks.waitForCaptureQueueIdle(); }
  expect((await getRun(run.id))?.completedAt).toBeTypeOf('number');
  expect((await getRun(run.id))?.providerRuns.gemini).toMatchObject({ status: 'abandoned', completedAt: 123 });
  expect(platform.notify.mock.calls.filter(([id]) => id === 'run:' + run.id)).toHaveLength(1);
});

it('bounds local diagnostics and excludes payloads, private paths and exception text', async () => {
  const { job, run, save } = await enqueueReport();
  const secret = 'private clipboard https://example.test/secret /home/private/report.md';
  for (let attempt = 0; attempt < MAX_EVENTS + 2; attempt++) trace('capture.retry', { ...job, attempt });
  const error = new DOMException(secret, 'QuotaExceededError');
  trace('save.worker_failed', { runId: run.id, provider: job.provider, attemptId: save.id }, error);
  const snapshot = await readDiagnostics();
  expect(snapshot.events).toHaveLength(MAX_EVENTS);
  expect(snapshot.events.at(-1)).toMatchObject({
    runId: run.id.slice(0, 8), attemptId: save.id.slice(0, 8), error: 'QuotaExceededError',
  });
  expect(snapshot.saves).toMatchObject([{ state: 'queued', attemptId: save.id.slice(0, 8) }]);
  for (const text of [secret, run.id, job.domMarkdown, run.query, save.id]) {
    expect(JSON.stringify(snapshot)).not.toContain(text);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(text);
  }
  await hooks.handleRequest({ type: 'diagnostics:clear' }, {});
  expect((await readDiagnostics()).events).toEqual([]);
  expect(await getCapture(job.id)).toBeDefined();
  expect(await (await db()).get('saves', save.id)).toEqual(save);
});

it('stores launch trace steps only from their provider tab and reconstructs selector metadata', async () => {
  const { run } = fixture(1, 'gemini', 0);
  await putRun(run);
  const secret = 'private prompt and https://example.test/session';
  const message = {
    type: 'content:launch-trace', runId: run.id, provider: 'gemini',
    steps: [
      { stage: 'modeSubmenu', outcome: 'opened', selectorIndex: 0, elapsedMs: 12, selector: secret },
      { stage: 'draft', outcome: 'changed', insertion: 'paste', text: secret },
      { stage: 'draft', outcome: 'changed', selectorIndex: 1000, elapsedMs: Infinity, checkId: secret },
    ],
  } as const;
  const request = { ...message, steps: [...message.steps] };
  const sender = { tab: { id: run.providerRuns.gemini!.tabId }, url: 'https://gemini.google.com/app', frameId: 0 } as Parameters<typeof hooks.handleRequest>[1];
  expect(await hooks.handleRequest(request, { ...sender, frameId: 1 })).toMatchObject({ ok: false });
  expect(await hooks.handleRequest(request, { ...sender, url: 'https://example.test/' })).toMatchObject({ ok: false });
  expect((await readDiagnostics()).events.filter((event) => event.launch)).toHaveLength(0);
  expect(await hooks.handleRequest(request, sender)).toEqual({ ok: true });
  const events = (await readDiagnostics()).events.filter((event) => event.launch);
  expect(events).toMatchObject([
    { runId: run.id.slice(0, 8), launch: { stage: 'modeSubmenu', selector: expect.stringMatching(/more tools/i), elapsedMs: 12 } },
    { launch: { stage: 'draft', insertion: 'paste', outcome: 'changed' } },
    { launch: { stage: 'draft', outcome: 'changed', elapsedMs: undefined, selectorIndex: undefined } },
  ]);
  expect(JSON.stringify(events)).not.toContain(secret);
  expect(JSON.stringify(events)).not.toContain(run.id);
});

/** Only `Date.now` moves, so fake-indexeddb keeps its real timers. */
function controlClock() {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return {
    async sweep(elapsedMs: number) {
      now += elapsedMs;
      await hooks.reconcileRuns();
    },
  };
}

const fileNotices = () => platform.notify.mock.calls.filter(([id]) => id.startsWith('file:'));

const unwrittenFailures = {
  settings: () => vi.spyOn(browser.storage.sync, 'get').mockRejectedValue(new Error('settings unavailable')),
  blob: () => platform.createBlob.mockRejectedValue(new Error('Clipboard operation timed out')),
  download: () => platform.downloadText.mockRejectedValue(new Error('downloads unavailable')),
};
const failureStages = Object.keys(unwrittenFailures) as (keyof typeof unwrittenFailures)[];

it.each(failureStages)('retries a %s failure on a later sweep because nothing was written', async (stage) => {
  const { save, row } = await enqueueReport();
  const clock = controlClock();
  const fault = unwrittenFailures[stage]();
  await hooks.saves.schedule(save.id);
  expect((await row()).delivery).toEqual({ attemptId: save.id, state: 'queued' });
  // No destination may stay behind, or a restart would look for a file that was never written.
  const queued = await (await db()).get('saves', save.id);
  expect([queued?.destination, queued?.downloadUrl, queued?.requestedRelativePath]).toEqual([undefined, undefined, undefined]);
  expect((await readDiagnostics()).events).toContainEqual(expect.objectContaining({ event: 'save.retry', attempt: 1 }));
  const calls = fault.mock.calls.length;
  // Worker restarts sweep again at once. They must not use up the remaining attempts.
  await clock.sweep(1_000);
  await clock.sweep(1_000);
  expect(fault.mock.calls.length).toBe(calls);
  fault.mockReset();
  if (stage === 'settings') vi.mocked(browser.storage.sync.get).mockImplementation(async () => ({}));
  if (stage === 'blob') platform.createBlob.mockResolvedValue('blob:test/recovered');
  if (stage === 'download') platform.downloadText.mockResolvedValue(100);
  await clock.sweep(60_000);
  expect((await row()).delivery).toMatchObject({ attemptId: save.id, state: 'saved' });
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
  expect(fileNotices()).toHaveLength(0);
});

it.each(failureStages)('reports a lasting %s failure once after three attempts and accepts an explicit retry', async (stage) => {
  const { run, save, row } = await enqueueReport();
  const clock = controlClock();
  const fault = unwrittenFailures[stage]();
  await hooks.saves.schedule(save.id);
  await clock.sweep(60_000);
  expect((await row()).delivery?.state).toBe('queued');
  // A clock that moves backwards must not postpone the next attempt.
  await clock.sweep(-3_600_000);
  expect((await row()).delivery?.state).toBe('failed');
  await clock.sweep(60_000);
  expect(fileNotices()).toHaveLength(1);
  expect(await (await db()).count('saves')).toBe(0);
  fault.mockReset();
  if (stage === 'settings') vi.mocked(browser.storage.sync.get).mockImplementation(async () => ({}));
  if (stage === 'blob') platform.createBlob.mockResolvedValue('blob:test/recovered');
  if (stage === 'download') platform.downloadText.mockResolvedValue(100);
  await hooks.saves.change(run.id, save.provider, 'save', save.id);
  await hooks.saves.idle();
  expect((await row()).delivery?.state).toBe('saved');
});

it('retries the queue update after repeated database errors without charging another delivery attempt', async () => {
  const { save, row } = await enqueueReport();
  const clock = controlClock();
  platform.downloadText.mockRejectedValueOnce(new Error('browser refused to start'))
    .mockRejectedValueOnce(new Error('browser still unavailable'));
  const fault = rejectWrites((store, value) => store === 'saves' && value.id === save.id
    && 'destination' in value && value.destination === undefined);
  try {
    await hooks.saves.schedule(save.id);
    await clock.sweep(60_000);
    await clock.sweep(60_000);
    expect((await row()).delivery?.state).toBe('saving');
    expect((await (await db()).get('saves', save.id))?.downloadUrl).toBeDefined();
    expect(platform.downloadText).toHaveBeenCalledTimes(1);
    expect(platform.downloadState).not.toHaveBeenCalled();
  } finally { fault.mockRestore(); }

  await clock.sweep(60_000);
  expect((await (await db()).get('saves', save.id))).toMatchObject({ attempts: 2, downloadUrl: undefined });
  expect((await row()).delivery?.state).toBe('queued');
  expect(platform.downloadState).not.toHaveBeenCalled();
  await clock.sweep(60_000);
  expect((await row()).delivery?.state).toBe('saved');
  expect(platform.downloadText).toHaveBeenCalledTimes(3);
  expect(platform.downloadState).toHaveBeenCalledTimes(1);
  expect(fileNotices()).toHaveLength(0);
});

it('fails at once when the report version behind a save is gone', async () => {
  const { job, save, row } = await enqueueReport();
  await (await db()).delete('captures', job.id);
  await hooks.saves.schedule(save.id);
  expect((await row()).delivery?.state).toBe('failed');
  expect(platform.downloadText).not.toHaveBeenCalled();
});

it.each(['rejected', 'empty'])('waits for the completion event after one %s download lookup', async (lookup) => {
  const { save, row } = await enqueueReport();
  if (lookup === 'rejected') platform.downloadState.mockRejectedValueOnce(new Error('lookup unavailable'));
  else platform.downloadState.mockResolvedValueOnce('missing');
  await hooks.saves.schedule(save.id);
  expect((await row()).delivery?.state).toBe('saving');
  await hooks.saves.resume(100);
  await hooks.saves.idle();
  expect((await row()).delivery?.state).toBe('saved');
  expect((await row()).saveReceipt?.downloadId).toBe(100);
  expect(fileNotices()).toHaveLength(0);
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
});

it('asks for a check only after three spaced lookups find no download', async () => {
  const { save, row } = await enqueueReport();
  const clock = controlClock();
  // Two failed deliveries first: verification still gets all three of its own lookups.
  platform.createBlob.mockRejectedValueOnce(new Error('timed out')).mockRejectedValueOnce(new Error('timed out'));
  platform.downloadState.mockResolvedValue('missing');
  await hooks.saves.schedule(save.id);
  await clock.sweep(60_000);
  await clock.sweep(60_000);
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
  for (let restart = 0; restart < 5; restart++) await clock.sweep(1_000);
  expect((await row()).delivery?.state).toBe('saving');
  await clock.sweep(60_000);
  expect((await row()).delivery?.state).toBe('saving');
  await clock.sweep(60_000);
  expect((await row()).delivery).toMatchObject({ state: 'uncertain', destination: 'downloads' });
  expect(fileNotices()).toHaveLength(1);
  expect(await (await db()).count('saves')).toBe(0);
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
});

it('keeps a fresh lookup budget across restart when the download ID could not be saved', async () => {
  const { save, row } = await enqueueReport();
  const clock = controlClock();
  platform.createBlob.mockRejectedValueOnce(new Error('blob setup failed'))
    .mockRejectedValueOnce(new Error('blob setup failed'));
  platform.downloadState.mockResolvedValueOnce('saving').mockResolvedValue('missing');
  await hooks.saves.schedule(save.id);
  await clock.sweep(60_000);
  const fault = rejectWrites((store, value) => store === 'saves' && value.id === save.id
    && 'downloadId' in value && value.downloadId === 100);
  try { await clock.sweep(60_000); }
  finally { fault.mockRestore(); }
  const started = await (await db()).get('saves', save.id);
  expect(started).toMatchObject({ attempts: 2, lookupAttempts: 0, downloadUrl: expect.any(String) });
  expect(started?.downloadId).toBeUndefined();

  hooks.resetBrowserSession();
  await clock.sweep(60_000);
  expect(platform.downloadState).toHaveBeenLastCalledWith(started?.downloadUrl, undefined);
  expect((await row()).delivery?.state).toBe('saving');
  await clock.sweep(60_000);
  expect((await row()).delivery?.state).toBe('saving');
  expect(fileNotices()).toHaveLength(0);
  await clock.sweep(60_000);
  expect((await row()).delivery?.state).toBe('uncertain');
  expect(fileNotices()).toHaveLength(1);
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
});

it.each([100, undefined])('verifies a legacy started download with ID %s without starting it again', async (downloadId) => {
  const { run, save, row } = await enqueueReport();
  const clock = controlClock();
  const current = (await getRun(run.id))!;
  current.providerRuns.chatgpt!.delivery = { attemptId: save.id, destination: 'downloads', state: 'saving' };
  await putRun(current, [{
    ...save, destination: 'downloads', downloadUrl: 'blob:test/legacy', downloadId,
    attempts: 2, attemptedAt: Date.now(),
  }]);
  platform.downloadState.mockResolvedValue('missing');

  await clock.sweep(60_000);
  if (downloadId === undefined) {
    expect((await row()).delivery?.state).toBe('saving');
    await clock.sweep(60_000);
    expect((await row()).delivery?.state).toBe('saving');
    await clock.sweep(60_000);
  }
  expect((await row()).delivery?.state).toBe('uncertain');
  expect(fileNotices()).toHaveLength(1);
  expect(platform.downloadText).not.toHaveBeenCalled();
});

it.each([
  { event: 'matching', downloadId: 100, state: 'saved', lookups: 4, notices: 0 },
  { event: 'unrelated', downloadId: 101, state: 'uncertain', lookups: 3, notices: 1 },
])('handles a $event completion event while the final lookup and event scan overlap', async ({ downloadId, state, lookups, notices }) => {
  const { save, row } = await enqueueReport();
  const clock = controlClock();
  const lookup = gate();
  platform.downloadState.mockResolvedValueOnce('missing').mockResolvedValueOnce('missing')
    .mockImplementationOnce(async () => { await lookup.wait; return 'missing'; })
    .mockResolvedValue('saved');
  await hooks.saves.schedule(save.id);
  await clock.sweep(60_000);
  const database = await db();
  const started = (await database.get('saves', save.id))!;
  const sweep = clock.sweep(60_000);
  try {
    await vi.waitFor(() => expect(platform.downloadState).toHaveBeenCalledTimes(3));
    const scan = Promise.withResolvers<SaveJob[]>();
    const readSaves = vi.spyOn(database, 'getAll').mockReturnValueOnce(scan.promise);
    const event = hooks.saves.resume(downloadId);
    try {
      await vi.waitFor(() => expect(readSaves).toHaveBeenCalledWith('saves'));
      lookup.release();
      await sweep;
      // The event's database scan is still pending at the point of finalization.
      expect((await row()).delivery?.state).toBe(state);
    } finally {
      readSaves.mockRestore();
      scan.resolve([started]);
      await event;
      await hooks.saves.idle();
    }
  } finally { lookup.release(); await sweep; }
  expect(platform.downloadState).toHaveBeenCalledTimes(lookups);
  expect(fileNotices()).toHaveLength(notices);
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
});

it('never starts an external write when recording the attempt fails', async () => {
  const { save, row } = await enqueueReport();
  const fault = rejectWrites((store, value) => store === 'saves' && value.id === save.id);
  await hooks.saves.schedule(save.id);
  expect(platform.downloadText).not.toHaveBeenCalled();
  expect((await row()).delivery?.state).toBe('queued');
  fault.mockRestore();
  await hooks.saves.resume();
  await hooks.saves.idle();
  expect((await row()).delivery?.state).toBe('saved');
  expect(platform.downloadText).toHaveBeenCalledTimes(1);
});
