import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundEvent, RuntimeRequest } from '../src/messages';

let listener: (event: BackgroundEvent) => Promise<unknown>;
let messages: RuntimeRequest[];

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  messages = [];
  document.body.replaceChildren();
  vi.stubGlobal('location', new URL('https://claude.ai/chat/review'));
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
  await listener?.({ type: 'content:stop', runId: 'claude-run' });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Claude current-response selection', () => {
  it('prefers the latest streaming response over an earlier finished selector match', async () => {
    document.body.innerHTML = `
      <div style="position:fixed" data-testid="assistant-message" data-is-streaming="false">Earlier finished answer</div>
      <div style="position:fixed" data-testid="assistant-message" data-is-streaming="true">Current streaming answer</div>
    `;

    await expect(listener({ type: 'capture:dom-current', provider: 'claude' })).resolves.toMatchObject({
      provider: 'claude',
      pageUrl: 'https://claude.ai/chat/review',
      domMarkdown: 'Current streaming answer',
    });
  });

  it('uses the final-selector guard for automatic capture while a newer candidate streams', async () => {
    document.body.innerHTML = `
      <div style="position:fixed" data-testid="assistant-message" data-is-streaming="false">Earlier finished answer</div>
      <div id="current" style="position:fixed" data-testid="assistant-message" data-is-streaming="true">
        Current streaming answer
        <button style="position:fixed" aria-label="Copy response">Copy</button>
      </div>
    `;
    await listener({
      type: 'content:start', runId: 'claude-run', provider: 'claude', query: 'Research topic', appendString: '',
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: true, status: 'researching',
      conversationKey: 'https://claude.ai/chat/review',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:capture' }));

    document.querySelector('#current')!.remove();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:capture' }));

    document.body.insertAdjacentHTML('beforeend', `
      <div id="current" style="position:fixed" data-testid="assistant-message" data-is-streaming="false">
        Current finished answer
        <button style="position:fixed" aria-label="Copy response">Copy</button>
      </div>
    `);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'content:capture', domMarkdown: expect.stringContaining('Current finished answer'),
    }));
  });

  it('collapses nested selector matches to the outer response for manual capture', async () => {
    document.body.innerHTML = `
      <div style="position:fixed" data-is-streaming="false">
        Outer report text
        <div style="position:fixed" data-testid="assistant-message">Nested report text</div>
      </div>
    `;
    const snapshot = await listener({ type: 'capture:dom-current', provider: 'claude' }) as { domMarkdown: string };
    expect(snapshot.domMarkdown).toContain('Outer report text');
    expect(snapshot.domMarkdown.match(/Nested report text/g)).toHaveLength(1);
  });

  it('recovers a finished research artifact after a reload during submission', async () => {
    document.body.innerHTML = `
      <div style="position:fixed" data-testid="assistant-message" data-is-streaming="false">
        <button style="position:fixed" data-cds="CardLink" aria-label="Agent workflows: Research complete, 40 sources. Open research panel.">Research complete</button>
        <p>A brief chat summary.</p>
        <span style="position:fixed" role="button" data-testid="artifact-card-open" aria-label="View Full research report">Full research report</span>
        <div role="toolbar" data-testid="message-actions"><button style="position:fixed" data-testid="action-bar-copy" aria-label="Copy">Copy</button></div>
      </div>
      <div role="region" aria-label="Artifact panel: Unrelated report"><div role="group" aria-label="Unrelated report"><div class="standard-markdown"><h1>Unrelated report</h1></div></div></div>
    `;
    const openArtifact = vi.fn(() => {
      document.body.insertAdjacentHTML('beforeend', `
        <div role="region" aria-label="Artifact panel: Full research report">
          <div role="group" aria-label="Copy"><div class="standard-markdown">Toolbar markup</div></div>
          <div role="group" aria-label="Full research report"><div class="standard-markdown">
            <h1>Full research report</h1><p>Several controlled studies tested intervention effects. <a href="https://example.com/study">Read the study</a>.</p>
          </div></div>
        </div>
      `);
    });
    document.querySelector('[data-testid="artifact-card-open"]')!.addEventListener('click', openArtifact);
    await listener({
      type: 'content:start', runId: 'claude-run', provider: 'claude', query: 'Research topic', appendString: '',
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: true, status: 'submitting',
      conversationKey: 'https://claude.ai/chat/review',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(openArtifact).toHaveBeenCalledTimes(1);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'content:state', status: 'researching' }));
    const result = messages.find((message) => message.type === 'content:capture');
    expect(result).toMatchObject({
      domOnly: true, title: 'Full research report',
      domMarkdown: expect.stringContaining('https://example.com/study'),
    });
    expect(result?.domMarkdown).not.toMatch(/brief chat summary|Unrelated report|Toolbar markup/);
  });
});

describe('Claude report panel', () => {
  function finishedResearch(open: () => void) {
    document.body.innerHTML = `
      <div style="position:fixed" data-testid="assistant-message" data-is-streaming="false">
        <button style="position:fixed" data-cds="CardLink" aria-label="Research complete, 12 sources.">Research complete</button>
        <p>A brief chat summary of the finished research.</p>
        <span style="position:fixed" role="button" data-testid="artifact-card-open" aria-label="View Report">Report</span>
        <div role="toolbar" data-testid="message-actions"><button style="position:fixed" data-testid="action-bar-copy" aria-label="Copy">Copy</button></div>
      </div>`;
    const click = vi.fn(open);
    document.querySelector('[data-testid="artifact-card-open"]')!.addEventListener('click', click);
    return click;
  }
  const panel = () => document.body.insertAdjacentHTML('beforeend', `<div role="region" aria-label="Artifact panel: Report">
    <div role="group" aria-label="Report"><div class="standard-markdown"><h1>Report</h1><p>The first findings are ready.</p></div></div></div>`);
  const monitor = () => listener({
    type: 'content:start', runId: 'claude-run', provider: 'claude', query: 'Research topic', appendString: '',
    geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: true, status: 'researching',
    conversationKey: 'https://claude.ai/chat/review',
  });
  const captures = () => messages.filter((message) => message.type === 'content:capture');

  it('waits for a panel that is still filling in', async () => {
    finishedResearch(() => {
      panel();
      for (const [index, delay] of [600, 1200].entries()) {
        setTimeout(() => document.querySelector('.standard-markdown')!.insertAdjacentHTML('beforeend', `<p>Late section ${index + 1}.</p>`), delay);
      }
    });
    await monitor();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(captures()).toHaveLength(1);
    expect(captures()[0]).toMatchObject({ domOnly: true, domMarkdown: expect.stringContaining('Late section 2.') });
    expect(captures()[0]).not.toHaveProperty('sourceWarnings');
  });

  it('saves the conversation response with a warning after the panel fails to open three times', async () => {
    const open = finishedResearch(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await monitor();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(captures()).toEqual([]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(open).toHaveBeenCalledTimes(3);
    expect(captures()).toEqual([expect.objectContaining({
      domMarkdown: expect.stringContaining('A brief chat summary'), copyControlObserved: true,
      sourceWarnings: [expect.stringContaining('Claude’s full report did not open')],
    })]);
    expect(captures()[0]).not.toHaveProperty('domOnly');
  });
});
