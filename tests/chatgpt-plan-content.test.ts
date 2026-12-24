import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHATGPT_PLAN_ORIGIN } from '../src/chatgpt-plan';
import type { BackgroundEvent, RuntimeRequest } from '../src/messages';

const CARD_URL = `${CHATGPT_PLAN_ORIGIN}/?app=skybridge`;
const originalTop = Object.getOwnPropertyDescriptor(window, 'top');
const originalParent = Object.getOwnPropertyDescriptor(window, 'parent');
const page = { postMessage: vi.fn() };
let requests: RuntimeRequest[];
let answer: (request: RuntimeRequest) => string | undefined;
let listener: (event: BackgroundEvent) => unknown;
let card: Document;

/** A completed report with two numbered citations and, when given, a Sources panel that lists `sources`. */
function completeReport(sources?: Record<string, string>) {
  card.body.innerHTML = `<main><div>Research completed in 4m</div><button aria-label="Export">Export</button>
    <button aria-label="Sources and activity" style="position:fixed">Sources and activity</button>
    <div class="_reportPage_1" style="position:fixed"><h1 style="position:fixed">Commuting evidence</h1>
      <p style="position:fixed">Protected routes help<sup data-citation-index="1" data-citation-interactive="true">1</sup> and cost little<sup data-citation-index="2" data-citation-interactive="true">2</sup>.</p>
    </div></main>`;
  card.querySelector<HTMLElement>('[aria-label="Export"]')!.style.position = 'fixed';
  const open = vi.fn(() => {
    if (!sources) return;
    card.querySelector('main')!.insertAdjacentHTML('beforeend', `<button role="tab" aria-selected="true" aria-controls="sources" style="position:fixed">Sources</button>
      <div id="sources" role="tabpanel">${Object.entries(sources).map(([index, url]) => (
    `<button aria-label="Open source ${index}"><a href="${url}"><div>Study ${index}</div><p>A long description of the study.</p></a></button>`)).join('')}</div>`);
  });
  card.querySelector('[aria-label="Sources and activity"]')!.addEventListener('click', open);
  return open;
}

const reports = () => requests.filter((request) => request.type === 'chatgpt:completed-plan-report');
const postFromPage = (data: unknown, { origin = 'https://chatgpt.com', source = page as unknown } = {}) => {
  const event = new MessageEvent('message', { data, origin });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
};

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  page.postMessage.mockClear();
  requests = [];
  answer = (request) => (request.type === 'chatgpt:check-plan-report' ? 'ready' : 'accepted');
  document.body.innerHTML = '<iframe id="root" style="position:fixed"></iframe>';
  card = document.implementation.createHTMLDocument();
  Object.defineProperty(document.querySelector('iframe')!, 'contentDocument', { value: card });
  Object.defineProperty(window, 'top', { configurable: true, value: page });
  Object.defineProperty(window, 'parent', { configurable: true, value: page });
  vi.stubGlobal('location', new URL(CARD_URL));
  vi.stubGlobal('defineContentScript', (value: unknown) => value);
  vi.stubGlobal('browser', { runtime: {
    onMessage: { addListener: (fn: typeof listener) => { listener = fn; }, removeListener: vi.fn() },
    sendMessage: vi.fn(async (request: RuntimeRequest) => {
      requests.push(request);
      return request.type === 'chatgpt:check-plan-start' ? { ok: true, chatgptPlan: 'waiting' } : { ok: true, chatgptReport: answer(request) };
    }),
  } });
});

async function attach() {
  const { default: entrypoint } = await import('../entrypoints/chatgpt-plan.content');
  (entrypoint as unknown as { main(ctx: unknown): void }).main({
    isInvalid: false,
    onInvalidated: vi.fn(),
    setInterval: (handler: () => void, ms: number) => setInterval(handler, ms),
    setTimeout: (handler: () => void, ms: number) => setTimeout(handler, ms),
    addEventListener: (target: EventTarget, type: string, handler: EventListener) => target.addEventListener(type, handler),
  });
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (originalTop) Object.defineProperty(window, 'top', originalTop);
  if (originalParent) Object.defineProperty(window, 'parent', originalParent);
});

describe('ChatGPT research card', () => {
  it('waits for the report to finish filling in before automatic capture', async () => {
    completeReport({ 1: 'https://example.org/one', 2: 'https://example.org/two_(2024)' });
    await attach();
    await vi.advanceTimersByTimeAsync(500);
    expect(reports()).toEqual([]);
    card.querySelector('.\\_reportPage_1')!.insertAdjacentHTML('beforeend', '<p style="position:fixed">A last section arrives late.</p>');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reports()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).toMatchObject({
      title: 'Commuting evidence',
      domMarkdown: expect.stringContaining('A last section arrives late.'),
      domCitations: [
        { url: 'https://example.org/one', title: 'Study 1' },
        { url: 'https://example.org/two_(2024)', title: 'Study 2' },
      ],
    });
    expect(reports()[0]).not.toHaveProperty('sourceWarnings');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reports()).toHaveLength(1);
  });

  it.each([
    ['no citation panel', undefined, 2, 'Protected routes help and cost little.'],
    ['part of its citations', { 1: 'https://example.org/one' }, 1, 'Protected routes help[1](https://example.org/one) and cost little.'],
  ] as const)('saves a report with %s and says what is missing', async (_name, sources, missing, text) => {
    const open = completeReport(sources);
    await attach();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).toMatchObject({
      domMarkdown: expect.stringContaining(text),
      sourceWarnings: [expect.stringContaining(`${missing} of 2 numbered citations`)],
    });
    expect(open.mock.calls.length).toBeGreaterThanOrEqual(sources ? 1 : 3);
  });

  it('saves a finished report whose attributes keep changing', async () => {
    completeReport({ 1: 'https://example.org/one', 2: 'https://example.org/two' });
    let ticks = 0;
    setInterval(() => { card.querySelector('p')!.setAttribute('data-state', String(ticks += 1)); }, 300);
    await attach();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reports()).toHaveLength(1);
  });

  it('keeps asking while its run cannot accept a report yet', async () => {
    completeReport({ 1: 'https://example.org/one', 2: 'https://example.org/two' });
    answer = () => 'waiting';
    await attach();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reports()).toEqual([]);
    answer = (request) => (request.type === 'chatgpt:check-plan-report' ? 'ready' : 'accepted');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reports()).toHaveLength(1);
  });

  it.each(['manual export', 'automatic capture'])('counts citations added during Sources loading for %s', async (path) => {
    completeReport({ 1: 'https://example.org/one' });
    if (path === 'manual export') answer = () => 'denied';
    await attach();
    postFromPage({ type: 'deep-research-fan-out:identify-card', token: 'mine' });
    const exported = path === 'manual export' ? listener({ type: 'chatgpt:read-plan-report', token: 'mine' }) : undefined;
    setTimeout(() => {
      card.querySelector('p')!.insertAdjacentHTML('beforeend',
        ' Additional claim<sup data-citation-index="3" data-citation-interactive="true">3</sup>.');
    }, 1500);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(exported ? await exported : reports()[0]).toMatchObject({
      domMarkdown: expect.stringContaining('Additional claim.'),
      sourceWarnings: [expect.stringContaining('2 of 3 numbered citations')],
    });
  });

  it('answers only for the token its page gave it', async () => {
    completeReport({ 1: 'https://example.org/one', 2: 'https://example.org/two' });
    answer = () => 'denied';
    await attach();
    const identify = { type: 'deep-research-fan-out:identify-card', token: 'mine' };
    postFromPage({ ...identify, token: 'wrong-origin' }, { origin: 'https://example.com' });
    postFromPage({ ...identify, token: 'wrong-source' }, { source: {} });
    expect(page.postMessage).not.toHaveBeenCalled();
    postFromPage(identify);
    expect(page.postMessage).toHaveBeenCalledWith({ type: 'deep-research-fan-out:card-identified', token: 'mine' }, 'https://chatgpt.com');

    expect(listener({ type: 'chatgpt:confirm-card', token: 'other' })).toBeUndefined();
    expect(listener({ type: 'chatgpt:read-plan-report', token: 'other' })).toBeUndefined();
    await expect(listener({ type: 'chatgpt:confirm-card', token: 'mine' })).resolves.toBe(true);
    const report = listener({ type: 'chatgpt:read-plan-report', token: 'mine' }) as Promise<unknown>;
    await vi.advanceTimersByTimeAsync(1500);
    await expect(report).resolves.toMatchObject({ title: 'Commuting evidence' });
    card.querySelector('main')!.firstElementChild!.textContent = 'Research in progress';
    await expect(listener({ type: 'chatgpt:read-plan-report', token: 'mine' })).resolves.toBeNull();
  });
});
