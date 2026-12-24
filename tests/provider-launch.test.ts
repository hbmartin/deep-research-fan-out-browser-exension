import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTERS } from '../src/adapters';
import type { BackgroundEvent, RuntimeRequest } from '../src/messages';
import { findElement } from '../src/selectors';
import type { ProviderId } from '../src/types';
import { LAUNCH_CHECK_TIMEOUT_MS } from '../src/launch-trace';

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

function page(controls: string, provider: ProviderId) {
  const editor = '<div id="prompt-textarea" role="textbox" contenteditable="true" style="position:fixed"></div>';
  document.body.innerHTML = (provider === 'gemini' ? `<rich-textarea>${editor}</rich-textarea>` : editor)
    + '<button id="send" data-testid="send-button" aria-label="Send message" style="position:fixed"></button>' + controls;
  const composer = document.querySelector<HTMLElement>('#prompt-textarea')!;
  const paste = vi.fn((event: ClipboardEvent) => {
    event.preventDefault();
    composer.replaceChildren(...event.clipboardData!.getData('text/plain').split('\n').map((text) => {
      const line = document.createElement('div');
      line.textContent = text;
      return line;
    }));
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
    await vi.advanceTimersByTimeAsync(10_000);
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

  it.each(['claude', 'grok'] as const)('recognizes longer %s Stop labels but not reading aloud', (provider) => {
    const matches = (label: string) => {
      document.body.innerHTML = `<button aria-label="${label}" style="position:fixed"></button>`;
      return Boolean(findElement(ADAPTERS[provider].selectors.streamingIndicator));
    };
    for (const label of ['Stop', 'Stop response', 'Stop model response', 'Stop generating response', 'Stop the current research']) expect(matches(label)).toBe(true);
    for (const label of ['Stop reading aloud', 'Stop reading response', 'Stop sharing', 'Response stopped']) expect(matches(label)).toBe(false);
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

  it.each([false, true])('puts the model back after a setup check when choosing a model closes the picker: %s', async (closesOnChoice) => {
    const { send, state } = modelPicker({ closesOnChoice });
    const result = await check();
    expect(result).toMatchObject({ ready: true, detail: 'Research mode and the sample draft verified. Stopped before Send.' });
    expect(result.steps.at(-1)).toMatchObject({ stage: 'modePrerequisite', outcome: 'restored' });
    expect(state).toEqual({ model: 'Astra', level: 2 });
    expect(send).not.toHaveBeenCalled();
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
