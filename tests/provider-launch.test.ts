import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTERS } from '../src/adapters';
import type { BackgroundEvent, RuntimeRequest } from '../src/messages';
import type { ProviderId } from '../src/types';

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

async function launch(provider: ProviderId): Promise<void> {
  vi.stubGlobal('location', new URL(ADAPTERS[provider].entryUrl));
  const { default: entrypoint } = await import('../entrypoints/providers.content');
  (entrypoint as unknown as { main(): void }).main();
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
});
