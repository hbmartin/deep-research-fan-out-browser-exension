// @vitest-environment node
import 'fake-indexeddb/auto';
import { deleteDB, openDB } from 'idb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReportDirectoryConfig } from '../src/types';

describe('research database upgrades', () => {
  beforeEach(async () => {
    vi.resetModules();
    await deleteDB('deep-research-fan-out');
  });

  it('clears prerelease research data while preserving the report-directory configuration', async () => {
    const versionTwo = await openDB('deep-research-fan-out', 2, {
      upgrade(database) {
        const runs = database.createObjectStore('runs', { keyPath: 'id' });
        runs.createIndex('by-created', 'createdAt');
        runs.createIndex('by-status', 'status');
        const jobs = database.createObjectStore('jobs', { keyPath: 'id' });
        jobs.createIndex('by-created', 'createdAt');
        jobs.createIndex('by-state', 'state');
        database.createObjectStore('captures');
        database.createObjectStore('redirects', { keyPath: 'wrapper' });
        database.createObjectStore('configuration');
      },
    });
    const config: ReportDirectoryConfig = {
      handle: { name: 'Research' } as unknown as FileSystemDirectoryHandle,
      displayName: 'Research', configuredAt: 42, needsReconnect: false,
    };
    await versionTwo.put('runs', { id: 'old-run', createdAt: 1, status: 'complete' });
    await versionTwo.put('jobs', { id: 'old-run:chatgpt', createdAt: 1, state: 'queued' });
    await versionTwo.put('captures', { rawMarkdown: 'old' }, 'old-run:chatgpt');
    await versionTwo.put('redirects', { wrapper: 'https://old.test', canonical: 'https://new.test', resolvedAt: 1 });
    await versionTwo.put('configuration', config, 'report-directory');
    versionTwo.close();

    const database = await import('../src/db');
    expect(await database.listRuns()).toEqual([]);
    expect(await database.getJob('old-run:chatgpt')).toBeUndefined();
    expect(await database.getCapture('old-run:chatgpt')).toBeUndefined();
    expect(await database.getRedirect('https://old.test')).toBeUndefined();
    expect(await database.getReportDirectoryConfig()).toEqual({ ...config, selectionId: expect.any(String) });

    const raw = await openDB('deep-research-fan-out', 4);
    expect(Array.from(raw.objectStoreNames)).toEqual([
      'captures', 'configuration', 'diagnostics', 'jobs', 'redirects', 'runs', 'saves',
    ]);
    expect(await raw.count('runs')).toBe(0);
    expect(await raw.count('jobs')).toBe(0);
    expect(await raw.count('captures')).toBe(0);
    expect(await raw.count('redirects')).toBe(0);
    raw.close();
    (await database.db()).close();
  });
});

it('upgrades a populated v3 database without touching existing history or backfilling saves', async () => {
  vi.resetModules();
  await deleteDB('deep-research-fan-out');
  const old = await openDB('deep-research-fan-out', 3, {
    upgrade(database) {
      const runs = database.createObjectStore('runs', { keyPath: 'id' });
      runs.createIndex('by-created', 'createdAt');
      runs.createIndex('by-status', 'status');
      const jobs = database.createObjectStore('jobs', { keyPath: 'id' });
      jobs.createIndex('by-created', 'createdAt');
      jobs.createIndex('by-state', 'state');
      database.createObjectStore('captures');
      database.createObjectStore('redirects', { keyPath: 'wrapper' });
      database.createObjectStore('configuration');
    },
  });
  const legacy = { provider: 'chatgpt', tabId: 5, status: 'complete', captureId: 'mixed:chatgpt',
    submittedQuery: 'test', appendString: '', degraded: false, attempts: 1, adapterVersion: 'test' };
  const run = { recordVersion: 2, id: 'mixed', query: 'test', createdAt: 1, windowId: 1,
    status: 'active', slug: 'test', reportFolder: 'reports', downloadFolder: 'downloads',
    providerRuns: { chatgpt: legacy, gemini: { ...legacy, provider: 'gemini', status: 'capturing', captureId: undefined } } };
  const job = { id: 'mixed:gemini', runId: 'mixed', provider: 'gemini', state: 'queued',
    tabId: 6, createdAt: 1, attempts: 0, domMarkdown: 'Retained report', domCitations: [] };
  const capture = { rawMarkdown: 'Old report', normalizedMarkdown: 'Old report', citations: [], captureMethod: 'dom_only' as const,
    unplacedCitationCount: 0, capturedAt: 1, urlsResolved: 0, urlsUnresolved: 0 };
  const folder = { displayName: 'Local reports', handle: { name: 'Local reports' }, configuredAt: 42, needsReconnect: false };
  await old.put('runs', run);
  await old.put('jobs', job);
  await old.put('captures', capture, legacy.captureId);
  await old.put('configuration', folder, 'report-directory');
  old.close();
  const { db, getRun, getJob, getReportDirectoryConfig, commitCaptureJob } = await import('../src/db');
  const current = await db();
  expect(await getRun(run.id)).toEqual(run);
  expect(await getJob(job.id)).toEqual(job);
  expect(await current.get('captures', legacy.captureId)).toEqual(capture);
  expect(await getReportDirectoryConfig()).toEqual({ ...folder, selectionId: expect.any(String) });
  expect(await current.count('saves')).toBe(0);
  await commitCaptureJob({ id: job.id, runId: run.id, provider: 'gemini', capture: { ...capture, rawMarkdown: 'New report' } });
  expect(await current.getAll('saves')).toMatchObject([{ provider: 'gemini', captureId: job.id }]);
  expect((await getRun(run.id))?.providerRuns.chatgpt).toEqual(legacy);
  current.close();
});
