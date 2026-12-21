import { afterEach, describe, expect, it, vi } from 'vitest';

function browserStub(createDocument: ReturnType<typeof vi.fn>, getContexts = vi.fn(async () => [])) {
  return {
    offscreen: { createDocument, closeDocument: vi.fn(async () => undefined) },
    runtime: {
      getContexts,
      getURL: vi.fn((path: string) => `chrome-extension://test${path}`),
      sendMessage: vi.fn(async () => undefined),
    },
  };
}

describe('offscreen platform lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('recreates a cached offscreen document when its runtime context disappeared', async () => {
    const createDocument = vi.fn(async () => undefined);
    const getContexts = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ contextType: 'OFFSCREEN_DOCUMENT' }]);
    vi.stubGlobal('browser', browserStub(createDocument, getContexts));
    const { platformTestHooks } = await import('../src/platform');

    await platformTestHooks.ensureOffscreen();
    await platformTestHooks.ensureOffscreen();
    await platformTestHooks.ensureOffscreen();
    expect(createDocument).toHaveBeenCalledTimes(2);
  });

  it('clears failed initialization so a later request can retry', async () => {
    const createDocument = vi.fn()
      .mockRejectedValueOnce(new Error('creation failed'))
      .mockResolvedValueOnce(undefined);
    vi.stubGlobal('browser', browserStub(createDocument));
    const { platformTestHooks } = await import('../src/platform');

    await expect(platformTestHooks.ensureOffscreen()).rejects.toThrow('creation failed');
    await expect(platformTestHooks.ensureOffscreen()).resolves.toBeUndefined();
    expect(createDocument).toHaveBeenCalledTimes(2);
  });

  it('removes and rejects an offscreen waiter when message delivery fails', async () => {
    vi.useFakeTimers();
    const stub = browserStub(vi.fn(async () => undefined));
    stub.runtime.sendMessage.mockRejectedValueOnce(new Error('worker unavailable'));
    vi.stubGlobal('browser', stub);
    const { platformTestHooks } = await import('../src/platform');

    await expect(platformTestHooks.offscreenRequest({ type: 'capture:clipboard-read' })).rejects.toThrow('worker unavailable');
    expect(platformTestHooks.getOffscreenWaiterCount()).toBe(0);
    await vi.runAllTimersAsync();
  });
});

describe('download evidence', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns a start failure if blob preparation fails or the browser rejects the download', async () => {
    const error = new Error('Downloads unavailable');
    const download = vi.fn().mockRejectedValue(error);
    const authorize = vi.fn(async () => undefined);
    vi.stubGlobal('browser', { downloads: { download } });
    vi.spyOn(URL, 'createObjectURL').mockImplementationOnce(() => { throw error; });
    const { createPlatform } = await import('../src/platform');
    const platform = createPlatform();

    await expect(platform.downloadText('report.md', '# report', authorize)).resolves.toEqual({ error });
    expect(authorize).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();

    await expect(platform.downloadText('report.md', '# report', authorize)).resolves.toEqual({ error });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('propagates authorization failure and preserves the ID if listener setup fails after a start', async () => {
    vi.useFakeTimers();
    const download = vi.fn().mockResolvedValue(42);
    const addListener = vi.fn(() => { throw new Error('Listener unavailable'); });
    const removeListener = vi.fn();
    vi.stubGlobal('browser', { downloads: { download, onChanged: { addListener, removeListener } } });
    const { createPlatform } = await import('../src/platform');
    const platform = createPlatform();
    const error = new Error('Could not authorize');

    await expect(platform.downloadText('report.md', '# report', async () => { throw error; })).rejects.toBe(error);
    expect(download).not.toHaveBeenCalled();
    await expect(platform.downloadText('report.md', '# report', async () => undefined)).resolves.toEqual({ id: 42 });
    expect(download).toHaveBeenCalledTimes(1);
    expect(addListener).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
  });

  it.each([
    ['complete', true, 'saved'],
    ['complete', false, 'uncertain'],
    ['in_progress', true, 'saving'],
    ['interrupted', false, 'failed'],
  ] as const)('maps the matching %s download with exists=%s to %s', async (state, exists, expected) => {
    const search = vi.fn(async () => [{ id: 1, url: 'blob:exact', state, exists }]);
    vi.stubGlobal('browser', { downloads: { search } });
    const { createPlatform } = await import('../src/platform');
    expect(await createPlatform().downloadState('blob:exact')).toBe(expected);
    expect(search).toHaveBeenCalledWith({ url: 'blob:exact' });
  });

  it('rejects a reused download ID and identical filename with a different blob URL', async () => {
    const search = vi.fn(async () => [{ id: 42, url: 'blob:other', filename: 'gemini.md', state: 'complete' }]);
    vi.stubGlobal('browser', { downloads: { search } });
    const { createPlatform } = await import('../src/platform');
    expect(await createPlatform().downloadState('blob:exact', 42)).toBe('missing');
  });

  it('separates an absent history item from a download whose file is gone', async () => {
    vi.stubGlobal('browser', { downloads: { search: vi.fn(async () => []) } });
    const { createPlatform } = await import('../src/platform');
    expect(await createPlatform().downloadState('blob:exact', 42)).toBe('missing');
  });
});

describe('tab messages', () => {
  afterEach(() => { vi.resetModules(); vi.unstubAllGlobals(); });

  it('addresses the page itself unless every frame is asked', async () => {
    const sendMessage = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('browser', { tabs: { sendMessage } });
    const { sendTabEvent } = await import('../src/platform');
    const event = { type: 'content:ping', provider: 'chatgpt' } as const;
    await sendTabEvent(4, event);
    await sendTabEvent(4, event, true);
    expect(sendMessage.mock.calls).toEqual([[4, event, { frameId: 0 }], [4, event]]);
  });
});
