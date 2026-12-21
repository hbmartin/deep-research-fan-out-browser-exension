import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundEvent, RuntimeRequest } from '../src/messages';

let listener: (event: BackgroundEvent) => Promise<unknown>;
let messages: RuntimeRequest[];

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  messages = [];
  document.body.replaceChildren();
  vi.stubGlobal('location', new URL('https://grok.com/c/review'));
  vi.stubGlobal('defineContentScript', (value: unknown) => value);
  vi.stubGlobal('browser', { runtime: {
    onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
    sendMessage: vi.fn(async (message: RuntimeRequest) => {
      messages.push(message);
      return { ok: true };
    }),
  } });
  const module = await import('../entrypoints/providers.content');
  (module.default as unknown as { main(): void }).main();
});

afterEach(async () => {
  await listener?.({ type: 'content:stop', runId: 'grok-run' });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Grok response-root selection', () => {
  it('captures the outer fallback wrapper when it contains the completed primary root', async () => {
    document.body.innerHTML = `
      <article style="position:fixed">
        Outer report framing
        <div data-testid="assistant-message">Completed nested report with evidence and conclusions.</div>
        <button style="position:fixed" aria-label="Copy response">Copy response</button>
      </article>
    `;
    await listener({
      type: 'content:start', runId: 'grok-run', provider: 'grok', query: 'Research topic', appendString: '',
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: true, status: 'researching',
      conversationKey: 'https://grok.com/c/review',
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(messages).toContainEqual(expect.objectContaining({
      type: 'content:capture',
      domMarkdown: expect.stringContaining('Outer report framing'),
    }));
  });

  it('uses the completed response footer once the live transcript is idle', async () => {
    document.body.innerHTML = `
      <div data-testid="chat-transcript-scroller" role="log" aria-busy="true" style="position:fixed">
        <span style="position:fixed">Thinking…</span>
        <div id="response-report">
          <div data-testid="assistant-message" role="article" style="position:fixed">
            <h2>Final report</h2>
            <p>Completed report findings and sources.</p>
          </div>
          <div data-testid="response-footer-actions">
            <div role="toolbar" aria-label="Response actions">
              <button style="position:fixed" aria-label="Copy response">Copy</button>
            </div>
          </div>
        </div>
      </div>
      <button style="position:fixed" aria-label="Stop reading aloud">Stop reading aloud</button>
    `;
    await listener({
      type: 'content:start', runId: 'grok-run', provider: 'grok', query: 'Research topic', appendString: '',
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: true, status: 'researching',
      conversationKey: 'https://grok.com/c/review',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:capture' }));

    document.querySelector('[role="log"]')!.setAttribute('aria-busy', 'false');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages.filter((message) => message.type === 'content:capture')).toEqual([
      expect.objectContaining({
        domMarkdown: expect.stringContaining('Completed report findings and sources.'), copyControlObserved: true,
      }),
    ]);
  });
});

describe('Grok answer sources', () => {
  /** A finished answer whose Sources control runs `open`. */
  function finishedAnswer(label: string, open: (toggle: HTMLElement) => void) {
    document.body.innerHTML = `<div data-testid="chat-transcript-scroller" role="log" aria-busy="false" style="position:fixed">
      <div id="response-report"><div data-testid="assistant-message" role="article" style="position:fixed">
        <h2>Final report</h2><p>Completed report findings with a <a style="position:fixed" href="https://example.com/cited">cited study</a>.</p></div>
        <div data-testid="response-footer-actions"><button style="position:fixed" data-testid="conversation-response-sources" aria-haspopup="dialog" aria-expanded="false">${label}</button>
          <div role="toolbar" aria-label="Response actions"><button style="position:fixed" aria-label="Copy response">Copy</button></div></div>
      </div></div>`;
    const toggle = document.querySelector<HTMLElement>('[data-testid="conversation-response-sources"]')!;
    toggle.addEventListener('click', () => {
      if (toggle.getAttribute('aria-expanded') === 'true') {
        toggle.setAttribute('aria-expanded', 'false');
        document.querySelector('#popover')?.remove();
        return;
      }
      toggle.setAttribute('aria-expanded', 'true');
      toggle.setAttribute('aria-controls', 'popover');
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog" id="popover"></div>');
      open(toggle);
    });
    return toggle;
  }
  const addSource = (name: string) => document.querySelector('#popover')?.insertAdjacentHTML('beforeend',
    `<a href="https://example.com/${name}"><div>Study ${name}</div><p>Its description.</p></a>`);
  async function captured() {
    await listener({
      type: 'content:start', runId: 'grok-run', provider: 'grok', query: 'Research topic', appendString: '',
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: true, status: 'researching',
      conversationKey: 'https://grok.com/c/review',
    });
    await vi.advanceTimersByTimeAsync(25_000);
    const captures = messages.filter((message) => message.type === 'content:capture');
    expect(captures).toHaveLength(1);
    return captures[0]!;
  }

  it('waits for the reported number of sources and still allows native Copy', async () => {
    const toggle = finishedAnswer('3 sources', () => {
      addSource('one');
      setTimeout(() => { addSource('two'); addSource('cited'); }, 1500);
    });
    const capture = await captured();
    expect(capture).toMatchObject({ copyControlObserved: true, domCitations: [
      { url: 'https://example.com/cited', title: 'cited study' },
      { url: 'https://example.com/one', title: 'Study one', sourceList: true },
      { url: 'https://example.com/two', title: 'Study two', sourceList: true },
    ] });
    for (const absent of ['domOnly', 'sourceWarnings']) expect(capture).not.toHaveProperty(absent);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('warns when the list stays shorter than its count', async () => {
    finishedAnswer('3 sources', () => addSource('one'));
    expect(await captured()).toMatchObject({ sourceWarnings: ['Grok reported 3 sources but 1 were captured.'] });
  });

  it('saves the report when the popover never lists its sources', async () => {
    const toggle = finishedAnswer('1 source', () => undefined);
    expect(await captured()).toMatchObject({
      domMarkdown: expect.stringContaining('Completed report findings'),
      researchTrail: { reportedResultCount: 1, warnings: [expect.stringContaining('did not open')] },
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('exports what it found and names what is missing', async () => {
    finishedAnswer('2 sources', () => addSource('one'));
    const response = listener({ type: 'capture:dom-current', provider: 'grok' });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(response).resolves.toMatchObject({
      domCitations: [{ url: 'https://example.com/cited' }, { url: 'https://example.com/one' }],
      sourceWarnings: ['Grok reported 2 sources but 1 were captured.'],
    });
  });
});
