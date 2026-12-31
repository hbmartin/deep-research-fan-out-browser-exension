import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTERS } from '../src/adapters';
import type { BackgroundEvent, RuntimeRequest } from '../src/messages';
import { findElement } from '../src/selectors';
import type { ProviderId } from '../src/types';
import { CHATGPT_PLAN_ORIGIN } from '../src/chatgpt-plan';
import { grokExpertQuery, LAUNCH_CHECK_TIMEOUT_MS } from '../src/launch-trace';

const query = 'Research topic\nCompare the evidence';
let listener: (event: BackgroundEvent) => Promise<unknown>;
let messages: RuntimeRequest[];

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  messages = [];
  document.body.replaceChildren();
  vi.stubGlobal('defineContentScript', (value: unknown) => value);
  vi.stubGlobal('browser', { runtime: {
    onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
    sendMessage: vi.fn(async (message: RuntimeRequest) => {
      messages.push(message);
      return { ok: true };
    }),
  } });
});

afterEach(async () => {
  await listener?.({ type: 'content:stop', runId: 'launch-run' });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Adds one element per line, as the providers' editors do. */
function fill(composer: HTMLElement, draft: string) {
  composer.replaceChildren(...draft.split('\n').map((text) => {
    const line = document.createElement('div');
    line.textContent = text;
    return line;
  }));
}

function page(controls: string, provider: ProviderId) {
  const editor = '<div id="prompt-textarea" role="textbox" contenteditable="true" style="position:fixed"></div>';
  document.body.innerHTML = (provider === 'gemini' ? `<rich-textarea>${editor}</rich-textarea>` : editor)
    + '<button id="send" data-testid="send-button" aria-label="Send message" style="position:fixed"></button>' + controls;
  const composer = document.querySelector<HTMLElement>('#prompt-textarea')!;
  const paste = vi.fn((event: ClipboardEvent) => {
    event.preventDefault();
    fill(composer, event.clipboardData!.getData('text/plain'));
  });
  composer.addEventListener('paste', paste);
  const send = vi.fn(() => composer.innerText);
  document.querySelector('#send')!.addEventListener('click', send);
  return { composer, paste, send };
}

async function attach(url: string): Promise<void> {
  vi.stubGlobal('location', new URL(url));
  const { default: entrypoint } = await import('../entrypoints/providers.content');
  (entrypoint as unknown as { main(): void }).main();
}

async function launch(provider: ProviderId, url = ADAPTERS[provider].entryUrl): Promise<void> {
  await attach(url);
  const launchResult = listener({
    type: 'content:start', runId: 'launch-run', provider, query, appendString: '',
    geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: false, status: 'setting_mode',
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await launchResult;
}

describe('provider launch', () => {
  it('opens the ChatGPT composer menu and requires a selected research chip', async () => {
    const { send } = page('<button id="tools" aria-label="Add files and more" style="position:fixed"></button>', 'chatgpt');
    document.querySelector('#tools')!.addEventListener('click', () => {
      document.body.insertAdjacentHTML('beforeend', '<button id="deep" style="position:fixed">Deep research Get a detailed report</button>');
      document.querySelector('#deep')!.addEventListener('click', () => {
        document.body.insertAdjacentHTML('beforeend', '<span data-testid="deep-research-pill" style="position:fixed"></span>');
      });
    });

    await launch('chatgpt');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.results[0]?.value).toBe(query);
  });

  it('uses Claude’s attachment menu and the pressed Research mode indicator', async () => {
    const { send } = page(`
      <button id="voice" aria-label="Use voice mode" style="position:fixed"></button>
      <button data-testid="chat-input-attach" style="position:fixed"></button>
    `, 'claude');
    const voice = vi.fn();
    document.querySelector('#voice')!.addEventListener('click', voice);
    document.querySelector('[data-testid="chat-input-attach"]')!.addEventListener('click', () => {
      document.body.insertAdjacentHTML('beforeend', '<div role="menuitemcheckbox" data-testid="add-menu-research" aria-checked="false" style="position:fixed">Research</div>');
      document.querySelector('[data-testid="add-menu-research"]')!.addEventListener('click', () => {
        document.body.insertAdjacentHTML('beforeend', '<button aria-label="Research mode" aria-pressed="true" style="position:fixed"></button>');
      });
    });

    await launch('claude');
    expect(voice).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('opens Gemini’s More tools submenu and submits only after the research chip appears', async () => {
    const { send, paste } = page('<button id="tools" aria-label="Upload &amp; tools" style="position:fixed"></button>', 'gemini');
    document.querySelector('#tools')!.addEventListener('click', () => {
      document.body.insertAdjacentHTML('beforeend', '<gem-menu-item role="menuitem" aria-haspopup="menu" tabindex="-1" style="position:fixed">More tools</gem-menu-item>');
      document.querySelector('gem-menu-item')!.addEventListener('keydown', (event) => {
        if ((event as KeyboardEvent).key !== 'ArrowRight') return;
        document.body.insertAdjacentHTML('beforeend', '<gem-menu-item id="research" role="menuitemcheckbox" style="position:fixed">Deep research</gem-menu-item>');
        document.querySelector('#research')!.addEventListener('click', () => {
          document.body.insertAdjacentHTML('beforeend', '<span class="gem-attachment-content"><button aria-label="close Deep research" style="position:fixed"></button></span>');
        });
      });
    });

    await launch('gemini');
    expect(paste).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.results[0]?.value).toBe(query);
  });

  it('does not try a second insertion after Gemini paste changes the draft', async () => {
    const { composer, paste, send } = page('<span class="gem-attachment-content"><button aria-label="close Deep research" style="position:fixed"></button></span>', 'gemini');
    composer.removeEventListener('paste', paste);
    const changedPaste = vi.fn(() => { composer.textContent = 'Editor changed the draft'; });
    composer.addEventListener('paste', changedPaste);
    const beforeInput = vi.fn();
    composer.addEventListener('beforeinput', beforeInput);

    await launch('gemini');
    expect(changedPaste).toHaveBeenCalledTimes(1);
    expect(beforeInput).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.stringContaining('Could not verify the draft') }));
  });

  it.each([
    ['chatgpt', '<button id="tools" aria-label="Add files and more" style="position:fixed"></button>'],
    ['grok', '<button id="tools" aria-label="Model: Auto" style="position:fixed"></button>'],
  ] as const)('prefills %s exactly once and waits when only ordinary chat is available', async (provider, controls) => {
    const { composer, paste, send } = page(controls, provider);
    const open = vi.fn(() => {
      document.body.insertAdjacentHTML('beforeend', '<button role="menuitem" style="position:fixed">Web search</button>');
    });
    document.querySelector('#tools')!.addEventListener('click', open);

    await launch(provider);
    expect(open).toHaveBeenCalledTimes(provider === 'chatgpt' ? 1 : 0);
    expect(paste).toHaveBeenCalledTimes(1);
    expect(composer.innerText).toBe(query);
    expect(send).not.toHaveBeenCalled();
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required' }));
  });

  it('still launches when Grok exposes a dedicated DeepSearch toggle', async () => {
    const { send } = page('<button id="deep" aria-label="DeepSearch" aria-pressed="false" style="position:fixed"></button>', 'grok');
    const toggle = document.querySelector('#deep')!;
    toggle.addEventListener('click', () => toggle.setAttribute('aria-pressed', 'true'));

    await launch('grok');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('replaces a leftover draft in a real run', async () => {
    const { composer, paste, send } = page('<button aria-label="Research mode" aria-pressed="true" style="position:fixed"></button>', 'claude');
    composer.textContent = 'Unsent message';
    Object.defineProperty(document, 'execCommand', { configurable: true, value: (name: string) => {
      if (name === 'delete') composer.textContent = '';
      return true;
    } });
    try { await launch('claude'); } finally { Reflect.deleteProperty(document, 'execCommand'); }
    expect(paste).toHaveBeenCalledTimes(1);
    expect(send.mock.results[0]?.value).toBe(query);
  });

  it('closes a menu that keeps focus before it fills the draft', async () => {
    const { composer, send } = page('<button id="tools" data-testid="chat-input-attach" aria-expanded="false" style="position:fixed"></button>', 'claude');
    const tools = document.querySelector<HTMLElement>('#tools')!;
    composer.addEventListener('focus', () => { if (tools.getAttribute('aria-expanded') === 'true') tools.focus(); });
    tools.addEventListener('click', () => {
      tools.setAttribute('aria-expanded', 'true');
      document.body.insertAdjacentHTML('beforeend', '<div id="research" role="menuitemradio" aria-checked="false" tabindex="-1" style="position:fixed">ResearchFind and compare sources</div>');
      const research = document.querySelector('#research')!;
      research.addEventListener('click', () => {
        document.body.insertAdjacentHTML('beforeend', '<button aria-label="Research mode" aria-pressed="true" style="position:fixed"></button>');
      });
      research.addEventListener('keydown', (event) => {
        if ((event as KeyboardEvent).key !== 'Escape') return;
        tools.setAttribute('aria-expanded', 'false');
        research.remove();
      });
    });

    await launch('claude');
    expect(tools.getAttribute('aria-expanded')).toBe('false');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not read a menu’s leftover items as a cleared research mode', async () => {
    const { send } = page('<button id="tools" aria-label="Upload &amp; tools" aria-haspopup="menu" aria-expanded="false" style="position:fixed"></button>', 'gemini');
    const tools = document.querySelector<HTMLElement>('#tools')!;
    let selected = false;
    tools.addEventListener('click', () => {
      const expanded = tools.getAttribute('aria-expanded') !== 'true';
      tools.setAttribute('aria-expanded', String(expanded));
      if (!expanded) return;
      // Only an open menu shows the current state. The previous items stay on the page.
      document.querySelector('#research')?.remove();
      document.body.insertAdjacentHTML('beforeend', `<div id="research" role="menuitemcheckbox" aria-checked="${selected}" style="position:fixed">Deep research</div>`);
      document.querySelector('#research')!.addEventListener('click', () => {
        selected = true;
        tools.setAttribute('aria-expanded', 'false');
      });
    });

    await launch('gemini');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never clicks a plain Gemini toggle to check whether it is on', async () => {
    const { send } = page('<button id="deep" aria-label="Deep research" style="position:fixed"></button>', 'gemini');
    const toggle = vi.fn();
    document.querySelector('#deep')!.addEventListener('click', toggle);

    await launch('gemini');
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('waits for the Gemini research chip when its menu item has no checked state', async () => {
    const { send } = page('<button id="tools" aria-label="Tools" aria-expanded="false" style="position:fixed"></button>', 'gemini');
    const tools = document.querySelector<HTMLElement>('#tools')!;
    tools.addEventListener('click', () => {
      const expanded = tools.getAttribute('aria-expanded') !== 'true';
      tools.setAttribute('aria-expanded', String(expanded));
      document.querySelector('#research')?.remove();
      if (!expanded) return;
      document.body.insertAdjacentHTML('beforeend', '<div id="research" role="menuitem" style="position:fixed">Deep researchGet detailed reports</div>');
      document.querySelector('#research')!.addEventListener('click', () => {
        tools.click();
        setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<span data-test-id="deep-research-chip" style="position:fixed"></span>'), 2000);
      });
    });

    await launch('gemini');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('turns on research mode and retries when ChatGPT ignores the first draft', async () => {
    const { composer, paste, send } = page('<button id="deep" aria-label="Deep research" style="position:fixed"></button>', 'chatgpt');
    composer.removeEventListener('paste', paste);
    const ignored = vi.fn((event: Event) => event.preventDefault());
    composer.addEventListener('paste', ignored);
    document.querySelector('#deep')!.addEventListener('click', () => {
      composer.removeEventListener('paste', ignored);
      composer.addEventListener('paste', paste);
      document.body.insertAdjacentHTML('beforeend', '<span data-testid="deep-research-pill" style="position:fixed"></span>');
    });

    await launch('chatgpt');
    expect(ignored).toHaveBeenCalledTimes(1);
    expect(paste).toHaveBeenCalledTimes(1);
    expect(send.mock.results[0]?.value).toBe(query);
  });

  it('says that research mode is on when only the draft failed', async () => {
    const { composer, paste } = page('<span data-testid="deep-research-pill" style="position:fixed"></span>', 'chatgpt');
    composer.removeEventListener('paste', paste);
    composer.addEventListener('paste', (event) => event.preventDefault());

    await launch('chatgpt');
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required',
      detail: 'Could not verify the draft. Deep research is on. Replace the draft with your query before sending.' }));
  });

  it('uses a plain ChatGPT text box only after the editor had time to load', async () => {
    document.body.innerHTML = `<form><textarea id="prompt-textarea" style="position:fixed"></textarea></form>
      <button id="send" data-testid="send-button" aria-label="Send" style="position:fixed"></button>
      <span data-testid="deep-research-pill" style="position:fixed"></span>`;
    const textarea = document.querySelector('textarea')!;
    const send = vi.fn(() => textarea.value);
    document.querySelector('#send')!.addEventListener('click', send);

    await launch('chatgpt');
    expect(textarea.value).toBe('');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send.mock.results[0]?.value).toBe(query);
  });

  it('waits for Grok’s DeepSearch control before it falls back to Expert', async () => {
    const { send } = page('<button id="model" aria-haspopup="menu" aria-label="Model: Auto" aria-expanded="false" style="position:fixed"></button>', 'grok');
    const openModels = vi.fn();
    document.querySelector('#model')!.addEventListener('pointerdown', openModels);
    setTimeout(() => {
      document.body.insertAdjacentHTML('beforeend', '<button id="deep" aria-label="DeepSearch" aria-pressed="false" style="position:fixed"></button>');
      const toggle = document.querySelector('#deep')!;
      toggle.addEventListener('click', () => toggle.setAttribute('aria-pressed', 'true'));
    }, 2000);

    await launch('grok');
    expect(openModels).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.results[0]?.value).toBe(query);
  });

  it('requires a fresh run when the tab already shows an unrelated answer', async () => {
    const { composer, send } = page(`<button aria-label="Research mode" aria-pressed="true" style="position:fixed"></button>
      <div data-testid="assistant-message" data-is-streaming="false" style="position:fixed">
        <p>A finished answer that was already in this chat when setup reached the tab, with enough text to count as a report.</p>
        <div data-testid="message-actions"><button data-testid="action-bar-copy" aria-label="Copy" style="position:fixed"></button></div>
      </div>`, 'claude');
    await launch('claude', 'https://claude.ai/chat/already-started');
    expect(send).not.toHaveBeenCalled();
    expect(composer.innerText).toBe('');
    expect(messages).toContainEqual(expect.objectContaining({
      status: 'manual_required', reason: 'fresh_run_required', detail: expect.stringContaining('Start a fresh run'),
    }));
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:capture' }));
  });

  it('does not send when the tab opens a chat during setup', async () => {
    const { send } = page('<button id="deep" aria-label="DeepSearch" aria-pressed="false" style="position:fixed"></button>', 'grok');
    const toggle = document.querySelector('#deep')!;
    toggle.addEventListener('click', () => {
      toggle.setAttribute('aria-pressed', 'true');
      vi.stubGlobal('location', new URL('https://grok.com/c/another-chat'));
    });
    await launch('grok');
    expect(send).not.toHaveBeenCalled();
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.stringContaining('already started') }));
  });

  it('holds a repeated start until the setup in progress ends', async () => {
    const { send } = page('', 'claude');
    await attach(ADAPTERS.claude.entryUrl);
    const event: BackgroundEvent = { type: 'content:start', runId: 'launch-run', provider: 'claude', query, appendString: '', awaitLaunch: true,
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: false, status: 'setting_mode' };
    void listener(event);
    await vi.advanceTimersByTimeAsync(1000);
    let released = false;
    void listener(event).then(() => { released = true; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(released).toBe(false);
    document.body.insertAdjacentHTML('beforeend', '<button aria-label="Research mode" aria-pressed="true" style="position:fixed"></button>');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(released).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('leaves Send alone after the foreground deadline', async () => {
    const { send } = page('<button aria-label="Research mode" aria-pressed="true" style="position:fixed"></button>', 'claude');
    const button = document.querySelector<HTMLButtonElement>('#send')!;
    button.disabled = true;
    setTimeout(() => { button.disabled = false; }, 5500);
    await attach(ADAPTERS.claude.entryUrl);
    const result = listener({
      type: 'content:start', runId: 'launch-run', provider: 'claude', query, appendString: '', awaitLaunch: true,
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: false, status: 'setting_mode',
      launchDeadline: Date.now() + 5000,
    });
    await vi.advanceTimersByTimeAsync(8000);
    await result;
    expect(send).not.toHaveBeenCalled();
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.stringContaining('timed out') }));
  });

  it('preserves text typed after a ChatGPT setup check inserts its sample', async () => {
    const typed = 'An updated user draft';
    const { composer, send } = page('<button id="tools" aria-label="Add files and more" style="position:fixed"></button>', 'chatgpt');
    const insert = vi.fn((name: string, _show: boolean, text: string) => {
      if (name !== 'insertText') return false;
      composer.innerText = text;
      return true;
    });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: insert });
    try {
      document.querySelector('#tools')!.addEventListener('click', () => {
        composer.innerText = typed;
        document.body.insertAdjacentHTML('beforeend', '<span data-testid="deep-research-pill" style="position:fixed"></span>');
      });
      await attach(ADAPTERS.chatgpt.entryUrl);
      const result = listener({ type: 'content:check-launch', provider: 'chatgpt' });
      await vi.advanceTimersByTimeAsync(5000);
      await expect(result).resolves.toMatchObject({ ready: false, detail: expect.stringContaining('draft changed') });
      expect(composer.innerText).toBe(typed);
      expect(insert).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('retries a setup check when ChatGPT replaces its editor with an empty one', async () => {
    const { composer, send } = page('<button id="tools" aria-label="Add files and more" style="position:fixed"></button>', 'chatgpt');
    const editor = () => document.querySelector<HTMLElement>('#prompt-textarea')!;
    const insert = vi.fn((name: string, _show: boolean, text: string) => {
      if (name === 'insertText') fill(editor(), text);
      return true;
    });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: insert });
    try {
      document.querySelector('#tools')!.addEventListener('click', () => {
        const fresh = composer.cloneNode() as HTMLElement;
        composer.replaceWith(fresh);
        document.body.insertAdjacentHTML('beforeend', '<span data-testid="deep-research-pill" style="position:fixed"></span>');
      });
      await attach(ADAPTERS.chatgpt.entryUrl);
      const result = listener({ type: 'content:check-launch', provider: 'chatgpt' });
      await vi.advanceTimersByTimeAsync(5000);
      await expect(result).resolves.toMatchObject({ ready: true });
      expect(insert.mock.calls.filter(([name]) => name === 'insertText')).toHaveLength(2);
      expect(send).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it.each(['claude', 'grok'] as const)('recognizes longer %s Stop labels but not reading aloud', (provider) => {
    const matches = (label: string) => {
      document.body.innerHTML = `<button aria-label="${label}" style="position:fixed"></button>`;
      return Boolean(findElement(ADAPTERS[provider].selectors.streamingIndicator));
    };
    for (const label of ['Stop', 'Stop response', 'Stop model response', 'Stop generating response', 'Stop the current research']) expect(matches(label)).toBe(true);
    for (const label of ['Stop reading aloud', 'Stop reading response', 'Stop sharing', 'Response stopped']) expect(matches(label)).toBe(false);
  });
});

describe('submission recovery', () => {
  const chat = 'https://claude.ai/chat/ours';
  const researchOn = '<button aria-label="Research mode" aria-pressed="true" style="position:fixed"></button>';
  const stop = '<button id="stop" aria-label="Stop response" style="position:fixed"></button>';
  const userMessage = (text: string) => `<div class="turn" data-testid="user-message" style="position:fixed">${text}</div>`;
  const finished = (text: string) => `<div class="turn" data-testid="assistant-message" data-is-streaming="false" style="position:fixed"><p>${text}</p>
    <div data-testid="message-actions"><button data-testid="action-bar-copy" aria-label="Copy" style="position:fixed"></button></div></div>`;
  let stored: { status: string; submission: string };
  let reject: (message: Extract<RuntimeRequest, { type: 'content:state' }>) => string | undefined;

  /** Answers like the coordinator, which records an attempt before it accepts a confirmation. */
  beforeEach(() => {
    stored = { status: 'setting_mode', submission: 'pending' };
    reject = () => undefined;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (value: unknown) => {
      const message = value as RuntimeRequest;
      messages.push(message);
      if (message.type !== 'content:state') return { ok: true };
      const code = reject(message)
        ?? (message.reason === 'submission_confirmed' && stored.submission !== 'attempted'
          || message.reason === 'fresh_run_required' && stored.submission !== 'pending' ? 'invalid_transition' : undefined);
      if (code) return { ok: false, error: code, code, providerState: { ...stored } };
      if (message.reason === 'submission_attempted') stored.submission = 'attempted';
      if (message.reason === 'submission_confirmed') stored.submission = 'confirmed';
      if (message.reason === 'fresh_run_required') stored.submission = 'fresh_run_required';
      stored.status = message.status;
      return { ok: true, providerState: { ...stored, submittedAt: message.submittedAt, conversationKey: message.conversationKey } };
    });
  });

  const reasons = () => messages.flatMap((message) => (message.type === 'content:state' && message.reason ? [message.reason] : []));
  const moveTo = (url: string) => vi.stubGlobal('location', new URL(url));
  const add = (html: string) => document.body.insertAdjacentHTML('beforeend', html);
  const start = (state: Partial<Extract<BackgroundEvent, { type: 'content:start' }>>) => listener({
    type: 'content:start', runId: 'launch-run', provider: 'claude', query, appendString: '',
    geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: true, status: 'submitting', ...state,
  });
  /** Attaches with a context, so trusted events reach the manual Send observer. */
  async function attachWithEvents(url: string) {
    moveTo(url);
    const handlers = new Map<string, (event: Event) => void>();
    const { default: entrypoint } = await import('../entrypoints/providers.content');
    (entrypoint as unknown as { main(ctx: unknown): void }).main({
      onInvalidated: vi.fn(),
      addEventListener: (_target: EventTarget, type: string, handler: (event: Event) => void) => { handlers.set(type, handler); },
    });
    return (event: Event, target: EventTarget) => {
      Object.defineProperties(event, { isTrusted: { value: true }, target: { value: target } });
      handlers.get(event.type)!(event);
    };
  }

  it('confirms a sent query when the provider is slow to show activity', async () => {
    const { composer, send } = page(researchOn, 'claude');
    document.querySelector('#send')!.addEventListener('click', () => { composer.replaceChildren(); moveTo(chat); });
    await launch('claude');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });
    add(stop);
    await vi.advanceTimersByTimeAsync(3000);
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });
    document.querySelector('#stop')!.insertAdjacentHTML('beforebegin', userMessage(query));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
    expect(reasons()).not.toContain('fresh_run_required');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('waits for its own chat after a failed Send instead of adopting an older one', async () => {
    const { send } = page(researchOn, 'claude');
    await launch('claude');
    await vi.advanceTimersByTimeAsync(20_000);
    document.querySelector('#prompt-textarea')!.replaceChildren();
    moveTo('https://claude.ai/chat/older');
    add(userMessage('An older question') + finished('An older answer with enough text to look like a finished report. '.repeat(3)));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });

    document.querySelectorAll('.turn').forEach((turn) => turn.remove());
    moveTo(chat);
    add(userMessage('<p>Research topic</p><p>Compare the evidence</p>') + finished('The answer to this run, which finished in the meantime. '.repeat(3)));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('ignores an unrelated chat that opens inside the initial confirmation window', async () => {
    const { composer } = page(researchOn, 'claude');
    document.querySelector('#send')!.addEventListener('click', () => {
      setTimeout(() => {
        composer.replaceChildren();
        moveTo('https://claude.ai/chat/older');
        add(userMessage('A different prompt') + stop);
      }, 8000);
    });
    await launch('claude');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });
    expect(reasons()).not.toContain('submission_confirmed');
  });

  it('ignores a matching historical turn when the latest reply belongs to another query', async () => {
    page(researchOn + userMessage(query) + finished('Answer to the older matching turn.')
      + userMessage('Unrelated follow-up question') + finished('Unrelated answer. '.repeat(8)), 'claude');
    stored = { status: 'submitting', submission: 'attempted' };
    await attach('https://claude.ai/chat/older');
    await start({ submission: 'attempted' });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(stored.submission).toBe('attempted');
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:capture' }));
  });

  it.each([
    ['ends differently', 'Paris?', 'Tokyo?'],
    ['adds a short instruction', 'Paris? Do not include Europe.', 'Paris?'],
    ['only contains the query', 'Paris? Then compare it with the earlier findings and explain every difference in detail.', 'Paris?'],
  ])('rejects a long turn that %s', async (_name, shown, requested) => {
    const prefix = 'Compare the findings based on the evidence. '.repeat(7);
    page(researchOn + userMessage(prefix + shown) + stop, 'claude');
    stored = { status: 'submitting', submission: 'attempted' };
    await attach('https://claude.ai/chat/older');
    await start({ submission: 'attempted', query: prefix + requested });
    await vi.advanceTimersByTimeAsync(5000);
    expect(stored.submission).toBe('attempted');
  });

  it.each([
    ['rendered its Markdown', '**Compare** the `evidence`:\n- first source\n1. Rank them\n2. Explain why',
      '<p><strong>Compare</strong> the <code>evidence</code>:</p><ul><li>first source</li></ul><ol><li>Rank them</li><li>Explain why</li></ol>'],
    ['added marked labels', query, '<span class="sr-only">You said:</span><p>Research topic</p><p>Compare the evidence</p><span data-testid="deep-research-pill">Deep research</span>'],
    ['changed its punctuation', 'Is it “Paris” — or not?', 'Is it "Paris" - or not?'],
    ['changed only punctuation at the end', 'Research Paris?', 'Research Paris!'],
  ])('confirms a turn whose provider %s', async (_name, requested, shown) => {
    page(researchOn + userMessage(shown) + stop, 'claude');
    stored = { status: 'submitting', submission: 'attempted' };
    await attach(chat);
    await start({ submission: 'attempted', query: requested });
    await vi.advanceTimersByTimeAsync(3000);
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
  });

  it.each(['cdk-visually-hidden', 'visually-hidden'])('confirms a Gemini turn whose bubble has a %s label', async (label) => {
    page(`<user-query style="position:fixed"><div class="query-text" role="heading" aria-level="2"><span class="${label}">You said</span>
      <p class="query-text-line">Research topic</p><p class="query-text-line">Compare the evidence</p></div></user-query>${stop}`, 'gemini');
    stored = { status: 'submitting', submission: 'attempted' };
    await attach('https://gemini.google.com/app/0123456789abcdef');
    await start({ provider: 'gemini', submission: 'attempted' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
  });

  it('recovers a finished report when the stale pending snapshot loses to a recorded Send', async () => {
    const { send } = page(userMessage(query) + finished('The finished report from the recorded Send. '.repeat(8)), 'claude');
    stored = { status: 'submitting', submission: 'attempted' };
    await attach(chat);
    await start({ submission: 'pending' });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(reasons()).toEqual(['fresh_run_required', 'submission_confirmed']);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'content:capture' }));
    expect(send).not.toHaveBeenCalled();
  });

  it('asks for attention when a stale pending snapshot meets a recorded Send that it cannot verify', async () => {
    const { send } = page(researchOn + userMessage('A different prompt') + stop, 'claude');
    stored = { status: 'submitting', submission: 'attempted' };
    await attach(chat);
    await start({ submission: 'pending' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.stringContaining('could not be verified yet') }));
    expect(send).not.toHaveBeenCalled();
  });

  it('sends a confirmation again after the browser reported an old address', async () => {
    const { composer } = page(researchOn, 'claude');
    document.querySelector('#send')!.addEventListener('click', () => { composer.replaceChildren(); moveTo(chat); add(userMessage(query) + stop); });
    let lagging = true;
    reject = (message) => {
      if (message.reason !== 'submission_confirmed' || !lagging) return undefined;
      lagging = false;
      return 'conversation_mismatch';
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await launch('claude');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reasons()).toEqual(['submission_attempted', 'submission_confirmed', 'submission_confirmed']);
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
  });

  it('records the Send before it clicks', async () => {
    page(researchOn, 'claude');
    const recorded: string[] = [];
    document.querySelector('#send')!.addEventListener('click', () => recorded.push(stored.submission));
    await launch('claude');
    expect(recorded).toEqual(['attempted']);
  });

  it('leaves Send alone when research mode clears during acknowledgement', async () => {
    const { send } = page(researchOn, 'claude');
    reject = (message) => {
      if (message.reason === 'submission_attempted') document.querySelector('[aria-pressed="true"]')!.setAttribute('aria-pressed', 'false');
      return undefined;
    };
    await launch('claude');
    expect(send).not.toHaveBeenCalled();
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });
    expect(messages).toContainEqual(expect.objectContaining({ detail: expect.stringContaining('mode changed before Send') }));
  });

  it('does not send when the Send cannot be recorded first', async () => {
    const { send } = page(researchOn, 'claude');
    reject = (message) => (message.reason === 'submission_attempted' ? 'conversation_mismatch' : undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await launch('claude');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).not.toHaveBeenCalled();
    expect(stored).toEqual({ status: 'manual_required', submission: 'pending' });
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.stringContaining('could not be recorded') }));
  });

  it('leaves Send alone when the foreground deadline passes while the Send is being recorded', async () => {
    const { send } = page(researchOn, 'claude');
    const respond = vi.mocked(browser.runtime.sendMessage).getMockImplementation() as unknown as (value: unknown) => Promise<unknown>;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (value: unknown) => {
      const response = await respond(value);
      if ((value as { reason?: string }).reason === 'submission_attempted') await new Promise((resolve) => setTimeout(resolve, 6000));
      return response;
    });
    await attach(ADAPTERS.claude.entryUrl);
    const result = start({ status: 'setting_mode', submission: 'pending', resumeOnly: false, awaitLaunch: true, launchDeadline: Date.now() + 5000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
    expect(send).not.toHaveBeenCalled();
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.stringContaining('timed out') }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).not.toHaveBeenCalled();
    expect(stored).toEqual({ status: 'manual_required', submission: 'attempted' });
  });

  it.each(['lost connection', 'missing reply'])('recovers through a manual Send after a %s at the Send record', async (failure) => {
    const { composer, send } = page(researchOn, 'claude');
    const respond = vi.mocked(browser.runtime.sendMessage).getMockImplementation() as unknown as (value: unknown) => Promise<unknown>;
    const failed = vi.fn();
    let acknowledgeAttention: (() => void) | undefined;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (value: unknown) => {
      const message = value as RuntimeRequest;
      if (message.type === 'content:state' && message.reason === 'submission_attempted' && message.status === 'submitting') {
        failed();
        if (failure === 'lost connection') throw new Error('Message port closed.');
        return new Promise(() => undefined);
      }
      const response = await respond(value);
      if (failure === 'missing reply' && message.type === 'content:state' && message.reason === 'automatic_send_blocked') {
        return new Promise<unknown>((resolve) => { acknowledgeAttention = () => resolve(response); });
      }
      return response;
    });
    const dispatch = await attachWithEvents(ADAPTERS.claude.entryUrl);
    const result = start({ status: 'setting_mode', submission: 'pending', resumeOnly: false, awaitLaunch: true, launchDeadline: Date.now() + 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
    expect(failed).toHaveBeenCalledTimes(failure === 'lost connection' ? 3 : 1);
    expect(send).not.toHaveBeenCalled();
    expect(stored).toEqual({ status: 'manual_required', submission: 'pending' });
    await start({ status: 'setting_mode', submission: 'pending', resumeOnly: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).not.toHaveBeenCalled();
    dispatch(new MouseEvent('click'), document.querySelector('#send')!);
    composer.replaceChildren();
    moveTo(chat);
    add(userMessage(query) + stop);
    // Manual Send must be observed even before the attention state reaches the content script.
    acknowledgeAttention?.();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
  });

  it('records a manual Send again when its first report was refused', async () => {
    const { composer } = page(researchOn, 'claude');
    fill(composer, query);
    stored.status = 'manual_required';
    let lagging = true;
    reject = (message) => {
      if (message.reason !== 'submission_attempted' || !lagging) return undefined;
      lagging = false;
      return 'conversation_mismatch';
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dispatch = await attachWithEvents(ADAPTERS.claude.entryUrl);
    await start({ status: 'manual_required', submission: 'pending' });
    dispatch(new MouseEvent('click'), document.querySelector('#send')!);
    composer.replaceChildren();
    moveTo(chat);
    add(userMessage(query) + stop);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
    expect(reasons()).not.toContain('fresh_run_required');
  });

  it('accepts a new research card while the composer holds a follow-up', async () => {
    const { composer } = page('<span data-testid="deep-research-pill" style="position:fixed"></span>', 'chatgpt');
    document.querySelector('#send')!.addEventListener('click', () => {
      composer.textContent = `${query}\nAdd a chart`;
      moveTo('https://chatgpt.com/c/ours');
      add(`<div data-message-author-role="user">${query}<span contenteditable="false" app-mention-name="deep-research" app-mention-path="app://connector_openai_deep_research">Deep research</span></div>`);
      const card = document.createElement('iframe');
      Object.defineProperty(card, 'src', { value: `${CHATGPT_PLAN_ORIGIN}/?app=skybridge` });
      card.title = 'Deep research';
      card.style.position = 'fixed';
      document.body.append(card);
    });
    await launch('chatgpt');
    expect(stored).toEqual({ status: 'researching', submission: 'confirmed' });
  });

  it.each([
    ['is still streaming', () => userMessage(query) + stop],
    ['already finished', () => userMessage(query) + finished('The finished report of this run, found after a reload. '.repeat(4))
      + userMessage('An unanswered follow-up')],
  ])('recovers an attempted run whose chat %s after a reload', async (_name, content) => {
    const { send } = page(researchOn + content(), 'claude');
    stored = { status: 'submitting', submission: 'attempted' };
    await attach(chat);
    await start({ submission: 'attempted' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reasons()).toEqual(['submission_confirmed']);
    await vi.advanceTimersByTimeAsync(10_000);
    if (!content().includes('stop')) expect(messages).toContainEqual(expect.objectContaining({ type: 'content:capture' }));
    expect(send).not.toHaveBeenCalled();
  });

  it('never repeats an attempted Send when setup is requested again', async () => {
    const { send } = page(researchOn, 'claude');
    await launch('claude');
    await vi.advanceTimersByTimeAsync(20_000);
    await start({ status: 'setting_mode', submission: 'attempted', resumeOnly: false });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([['Ctrl', { ctrlKey: true }, true], ['Cmd', { metaKey: true }, true], ['Shift', { shiftKey: true }, false]] as const)(
    'handles %s+Enter in the prepared draft', async (_name, modifier, sends) => {
      const { composer } = page('', 'claude');
      fill(composer, query);
      stored.status = 'manual_required';
      const dispatch = await attachWithEvents(ADAPTERS.claude.entryUrl);
      await start({ status: 'manual_required', submission: 'pending' });
      dispatch(new KeyboardEvent('keydown', { key: 'Enter', ...modifier }), composer);
      await vi.advanceTimersByTimeAsync(100);
      expect(reasons()).toEqual(sends ? ['submission_attempted'] : []);
    },
  );

  it('recognizes Grok’s stored Expert query after a reload', async () => {
    const { composer } = page('', 'grok');
    fill(composer, grokExpertQuery(query));
    stored.status = 'manual_required';
    const dispatch = await attachWithEvents(ADAPTERS.grok.entryUrl);
    await start({ provider: 'grok', status: 'manual_required', submission: 'pending', submittedQuery: grokExpertQuery(query) });
    dispatch(new MouseEvent('click'), document.querySelector('#send')!);
    await vi.advanceTimersByTimeAsync(100);
    expect(reasons()).toEqual(['submission_attempted']);
  });

  it('notices a quota limit that appears after an unconfirmed Send', async () => {
    page(researchOn, 'claude');
    await launch('claude');
    await vi.advanceTimersByTimeAsync(20_000);
    add('<div role="alert" style="position:fixed">You have reached your research limit.</div>');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(stored.status).toBe('quota_exhausted');
  });

  it('resumes setup after the tab briefly showed another provider page', async () => {
    const { send } = page('<button id="deep" aria-label="DeepSearch" aria-pressed="false" style="position:fixed"></button>', 'grok');
    const toggle = document.querySelector('#deep')!;
    toggle.addEventListener('click', () => {
      toggle.setAttribute('aria-pressed', 'true');
      moveTo('https://grok.com/settings/account');
    }, { once: true });
    await launch('grok');
    expect(send).not.toHaveBeenCalled();
    expect(reasons()).toEqual(['provider_navigation']);

    moveTo(ADAPTERS.grok.entryUrl);
    stored.status = 'setting_mode';
    void start({ provider: 'grok', status: 'setting_mode', submission: 'pending', resumeOnly: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('runs setup again after the coordinator refused a setup report', async () => {
    const { send } = page(researchOn, 'claude');
    reject = (message) => (message.status === 'submitting' && !message.reason ? 'conversation_mismatch' : undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await launch('claude');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(send).not.toHaveBeenCalled();
    expect(reasons()).toEqual([]);
    expect(stored).toEqual({ status: 'setting_mode', submission: 'pending' });

    reject = () => undefined;
    void start({ status: 'setting_mode', submission: 'pending', resumeOnly: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('runs setup again when its manual stop never reached the coordinator, after a detour: %s', async (detour) => {
    const { send } = page(researchOn, 'claude');
    const button = document.querySelector('#send')!;
    button.remove();
    reject = (message) => (message.status === 'manual_required' && !message.reason ? 'conversation_mismatch' : undefined);
    await launch('claude');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.stringContaining('send control was unavailable') }));
    expect(stored.status).toBe('submitting');
    if (detour) {
      moveTo('https://claude.ai/settings/account');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reasons()).toEqual(['provider_navigation']);
      expect(stored.status).toBe('manual_required');
      moveTo(ADAPTERS.claude.entryUrl);
      stored.status = 'setting_mode';
    }

    document.body.append(button);
    void start({ status: 'setting_mode', submission: 'pending', resumeOnly: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(stored).toEqual({ status: 'submitting', submission: 'attempted' });
  });

  it('records a manual Send of the plain draft after Grok’s Expert setup was interrupted', async () => {
    const { composer } = page('<button aria-haspopup="menu" aria-label="Model: Expert" aria-expanded="false" style="position:fixed"></button>', 'grok');
    const detour = (event: ClipboardEvent) => {
      if (event.clipboardData?.getData('text/plain') === grokExpertQuery(query)) moveTo('https://grok.com/settings/account');
    };
    composer.addEventListener('paste', detour);
    const dispatch = await attachWithEvents(ADAPTERS.grok.entryUrl);
    void start({ provider: 'grok', status: 'setting_mode', submission: 'pending', resumeOnly: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'content:state', status: 'submitting', grokExpert: true }));
    expect(reasons()).toEqual(['provider_navigation']);

    // The second pass finds DeepSearch but cannot turn it on, so it leaves the plain query for a manual Send.
    composer.removeEventListener('paste', detour);
    composer.replaceChildren();
    add('<div role="menuitemradio" aria-checked="false" style="position:fixed">DeepSearch</div>');
    moveTo(ADAPTERS.grok.entryUrl);
    stored.status = 'setting_mode';
    void start({ provider: 'grok', status: 'setting_mode', submission: 'pending', resumeOnly: false });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stored).toEqual({ status: 'manual_required', submission: 'pending' });
    dispatch(new MouseEvent('click'), document.querySelector('#send')!);
    await vi.advanceTimersByTimeAsync(100);
    expect(reasons()).toEqual(['provider_navigation', 'submission_attempted']);
  });

  it('rebuilds Grok’s query when a pre-Send detour changes Expert to DeepSearch', async () => {
    const { composer, send } = page('<button aria-haspopup="menu" aria-label="Model: Expert" aria-expanded="false" style="position:fixed"></button>', 'grok');
    const detour = (event: ClipboardEvent) => {
      if (event.clipboardData?.getData('text/plain') !== grokExpertQuery(query)) return;
      moveTo('https://grok.com/settings/account');
    };
    composer.addEventListener('paste', detour);
    await launch('grok');
    expect(send).not.toHaveBeenCalled();
    expect(messages).toContainEqual(expect.objectContaining({ type: 'content:state', status: 'submitting', grokExpert: true }));
    expect(reasons()).toContain('provider_navigation');

    composer.removeEventListener('paste', detour);
    composer.replaceChildren();
    add('<button aria-label="DeepSearch" aria-pressed="true" style="position:fixed"></button>');
    moveTo(ADAPTERS.grok.entryUrl);
    stored.status = 'setting_mode';
    await start({ provider: 'grok', status: 'setting_mode', submission: 'pending', resumeOnly: false, submittedQuery: grokExpertQuery(query) });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send.mock.results.map(({ value }) => value)).toEqual([query]);
  });
});

describe('ChatGPT model switch', () => {
  /** A picker with the original model on High. Deep research is listed only on Instant. */
  function modelPicker({ closesOnChoice = false, research = true, raisesEffort = (): boolean => true } = {}) {
    const fixture = page(`
      <button id="tools" aria-label="Add files and more" aria-expanded="false" style="position:fixed"></button>
      <button id="model" aria-label="select chatgpt model" aria-haspopup="menu" aria-expanded="false" data-selected-reasoning-effort="high" style="position:fixed"></button>
      <div id="menu"></div>`, 'chatgpt');
    const efforts = ['none', 'low', 'high'];
    const state = { model: 'Astra', level: 2 };
    const model = document.querySelector<HTMLElement>('#model')!;
    const tools = document.querySelector<HTMLElement>('#tools')!;
    const menu = document.querySelector<HTMLElement>('#menu')!;
    const close = () => {
      menu.replaceChildren();
      menu.removeAttribute('role');
      for (const trigger of [model, tools]) trigger.setAttribute('aria-expanded', 'false');
      model.removeAttribute('aria-hidden');
    };
    const render = (listing = false) => {
      menu.setAttribute('role', 'menu');
      menu.innerHTML = `
        <div id="list" role="menuitem" data-model-picker-view-toggle="true" style="position:fixed">Select model</div>
        <div ${listing ? '' : 'aria-hidden="true"'}>${['Astra', 'Default'].map((name) => (
          `<div class="choice" role="menuitemradio" aria-checked="${state.model === name}" data-name="${name}" style="position:fixed">${name}Suits most questions</div>`)).join('')}</div>
        <div id="power" role="menuitem" data-reasoning-slider="true" tabindex="-1" style="position:fixed"><span role="slider" aria-valuenow="${state.level}"></span></div>`;
      menu.querySelector('#list')!.addEventListener('click', () => render(true));
      menu.querySelectorAll<HTMLElement>('.choice').forEach((choice) => choice.addEventListener('click', () => {
        state.model = choice.dataset.name!;
        if (closesOnChoice) close(); else render();
      }));
      menu.querySelector('#power')!.addEventListener('keydown', (event) => {
        const { key } = event as KeyboardEvent;
        if (key === 'Escape') return close();
        const next = state.level + (key === 'ArrowLeft' ? -1 : 1);
        if ((state.model !== 'Default' && key === 'ArrowLeft') || !efforts[next] || (key === 'ArrowRight' && !raisesEffort())) return;
        state.level = next;
        model.setAttribute('data-selected-reasoning-effort', efforts[next]!);
        render();
      });
    };
    model.addEventListener('pointerdown', () => {
      model.setAttribute('aria-expanded', 'true');
      // A modal menu hides the rest of the page, its own button included.
      model.setAttribute('aria-hidden', 'true');
      render();
    });
    tools.addEventListener('click', () => {
      if (tools.getAttribute('aria-expanded') === 'true') return close();
      tools.setAttribute('aria-expanded', 'true');
      menu.innerHTML = state.level === 0 && research
        ? '<div id="deep" role="menuitemradio" style="position:fixed">Deep researchGet a detailed report</div>'
        : '<button style="position:fixed">Web search</button>';
      menu.querySelector('#deep')?.addEventListener('click', () => {
        close();
        document.body.insertAdjacentHTML('beforeend', '<span data-testid="deep-research-pill" style="position:fixed"></span>');
      });
    });
    return { ...fixture, state };
  }

  async function check() {
    await attach(ADAPTERS.chatgpt.entryUrl);
    const result = listener({ type: 'content:check-launch', provider: 'chatgpt' });
    await vi.advanceTimersByTimeAsync(40_000);
    return await result as { ready: boolean; detail: string; steps: { outcome: string }[] };
  }

  it.each([false, true])('switches to Instant when choosing a model closes the picker: %s', async (closesOnChoice) => {
    const { send, state } = modelPicker({ closesOnChoice });
    await launch('chatgpt');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state).toEqual({ model: 'Default', level: 0 });
    expect(send.mock.results[0]?.value).toBe(query);
  });

  it('puts the model back when Instant does not offer Deep research', async () => {
    const { send, state } = modelPicker({ research: false });
    await launch('chatgpt');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state).toEqual({ model: 'Astra', level: 2 });
    expect(send).not.toHaveBeenCalled();
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: expect.not.stringContaining('Choose your usual model') }));
  });

  it.each([true, false])('restores the model or warns when Send never appears: %s', async (restores) => {
    const { send, state } = modelPicker({ raisesEffort: () => restores });
    document.querySelector('#send')!.remove();
    await launch('chatgpt');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).not.toHaveBeenCalled();
    expect(state.level).toBe(restores ? 2 : 0);
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: restores
      ? 'The send control was unavailable. Send the pre-filled query manually.' : expect.stringContaining('Choose your usual model again.') }));
  });

  it.each([false, true])('puts the model back after a setup check when choosing a model closes the picker: %s', async (closesOnChoice) => {
    const { send, state } = modelPicker({ closesOnChoice });
    const result = await check();
    expect(result).toMatchObject({ ready: true, detail: 'Research mode and the sample draft verified. Stopped before Send.' });
    expect(result.steps.at(-1)).toMatchObject({ stage: 'modePrerequisite', outcome: 'restored' });
    expect(state).toEqual({ model: 'Astra', level: 2 });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([true, false])('puts the model back or says so when setup times out: %s', async (restores) => {
    const { send, state } = modelPicker({ research: false, raisesEffort: () => restores });
    await attach(ADAPTERS.chatgpt.entryUrl);
    void listener({
      type: 'content:start', runId: 'launch-run', provider: 'chatgpt', query, appendString: '', awaitLaunch: true,
      geminiAutoApprove: true, completionDebounceMs: 3000, resumeOnly: false, status: 'setting_mode', launchDeadline: Date.now() + 5000,
    });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(state).toEqual({ model: 'Default', level: 0 });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(state.level).toBe(restores ? 2 : 0);
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: restores
      ? 'Automatic setup timed out. Check the provider tab before sending.' : expect.stringContaining('Choose your usual model again.') }));
    expect(send).not.toHaveBeenCalled();
  });

  it.each([true, false])('puts the model back or says so when the page changes just before Send: %s', async (restores) => {
    const { send, state } = modelPicker({ raisesEffort: () => restores });
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (value: unknown) => {
      const message = value as RuntimeRequest;
      messages.push(message);
      if (message.type === 'content:state' && message.reason === 'submission_attempted') vi.stubGlobal('location', new URL('https://chatgpt.com/library'));
      return { ok: true };
    });
    await launch('chatgpt');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).not.toHaveBeenCalled();
    expect(state.level).toBe(restores ? 2 : 0);
    expect(messages).toContainEqual(expect.objectContaining({ status: 'manual_required', detail: restores
      ? 'The page changed before Send. Check the draft and send it from the provider tab.' : expect.stringContaining('Choose your usual model again.') }));
  });

  it('says so when a setup check could not put the model back', async () => {
    const { state } = modelPicker({ raisesEffort: () => false });
    const result = await check();
    expect(result).toMatchObject({ ready: true, detail: expect.stringContaining('Choose your usual model again.') });
    expect(state.level).toBe(0);
  });

  it('says so once when both attempts to put the model back fail', async () => {
    modelPicker({ research: false, raisesEffort: () => false });
    const result = await check();
    expect(result.ready).toBe(false);
    expect(result.detail.split('Choose your usual model again.')).toHaveLength(2);
  });

  it.each(['fails', 'runs out of time'])('puts the model back after a setup check whose first attempt %s', async (reason) => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => (ms === LAUNCH_CHECK_TIMEOUT_MS ? deadline : new AbortController()).signal);
    let presses = 0;
    const { state } = modelPicker({
      research: false,
      raisesEffort: () => {
        presses += 1;
        if (presses === 1 && reason === 'runs out of time') deadline.abort();
        return presses > 1;
      },
    });
    const result = await check();
    expect(result).toMatchObject({ ready: false, detail: expect.not.stringContaining('Choose your usual model') });
    expect(result.steps.at(-1)).toMatchObject({ stage: 'modePrerequisite', outcome: 'restored' });
    expect(state).toEqual({ model: 'Astra', level: 2 });
  });
});
