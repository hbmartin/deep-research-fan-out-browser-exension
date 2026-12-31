import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundEvent, RuntimeRequest } from '../src/messages';
import { canTransition } from '../src/state';
import type { ProviderRunStatus } from '../src/types';

let listener: (event: BackgroundEvent) => Promise<unknown>;
let messages: RuntimeRequest[];
let storedStatus: ProviderRunStatus;
let submittedAt: number | undefined;
let researchTimedOutAt: number | undefined;
let invalidTransitions: string[];
let planDebug: { planGuardCount(): number; planSnapshotBuildCount(): number };

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  messages = [];
  invalidTransitions = [];
  submittedAt = undefined;
  researchTimedOutAt = undefined;
  document.body.replaceChildren();
  vi.stubGlobal('location', new URL('https://gemini.google.com/app/review'));
  vi.stubGlobal('defineContentScript', (value: unknown) => value);
  vi.stubGlobal('browser', { runtime: {
    onMessage: { addListener: (fn: typeof listener) => { listener = fn; } },
    sendMessage: vi.fn(async (message: RuntimeRequest) => {
      messages.push(message);
      if (message.type !== 'content:state') return { ok: true };
      if (!canTransition(storedStatus, message.status)) {
        invalidTransitions.push(`${storedStatus} -> ${message.status}`);
        return { ok: false, error: 'Invalid transition' };
      }
      storedStatus = message.status;
      if (message.status === 'researching') {
        submittedAt = message.submittedAt;
        researchTimedOutAt = undefined;
      } else if (message.reason === 'research_timeout') {
        researchTimedOutAt ??= Date.now();
      }
      return { ok: true, providerState: { status: storedStatus, submittedAt, researchTimedOutAt } };
    }),
  } });
  const module = await import('../entrypoints/providers.content');
  planDebug = module.providerContentTestHooks;
  (module.default as unknown as { main(): void }).main();
});

afterEach(async () => {
  await listener?.({ type: 'content:stop', runId: 'gemini-run' });
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(invalidTransitions).toEqual([]);
});

function response(text: string): void {
  document.body.innerHTML = `<model-response style="position:fixed"><p>${text}</p></model-response>`;
}

function planButton(): HTMLButtonElement {
  const button = document.createElement('button');
  button.style.position = 'fixed';
  button.setAttribute('aria-label', 'Start research');
  button.textContent = 'Start research';
  document.body.append(button);
  return button;
}

function captures(): RuntimeRequest[] {
  return messages.filter((message) => message.type === 'content:capture');
}

async function start(
  status: 'researching' | 'manual_required' | 'awaiting_user',
  timedOut = false,
  startedAt = Date.now() - 45 * 60 * 1000,
  autoApprove = true,
): Promise<void> {
  storedStatus = status;
  submittedAt = startedAt;
  researchTimedOutAt = timedOut ? Date.now() - 60_000 : undefined;
  await listener({
    type: 'content:start', runId: 'gemini-run', provider: 'gemini', query: 'Research topic', appendString: '',
    geminiAutoApprove: autoApprove, completionDebounceMs: 3000, resumeOnly: true,
    status, submittedAt, researchTimedOutAt, conversationKey: 'https://gemini.google.com/app/review',
  });
}

describe('Gemini plan timeout recovery', () => {
  it('handles a visible plan before a simultaneous Stop control', async () => {
    response('A research plan is ready for approval.');
    const plan = planButton();
    const click = vi.fn();
    plan.addEventListener('click', click);
    document.body.insertAdjacentHTML('beforeend', '<button style="position:fixed" aria-label="Stop response"></button>');

    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);

    expect(click).toHaveBeenCalledTimes(1);
    expect(storedStatus).toBe('awaiting_user');
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:state', status: 'researching' }));

    plan.remove();
    document.querySelector('[aria-label="Stop response"]')!.remove();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(storedStatus).toBe('researching');
  });

  it('times out, retries a persistent plan three times, then asks the user', async () => {
    response('A research plan is ready for approval.');
    const plan = planButton();
    const click = vi.fn();
    plan.addEventListener('click', click);

    await start('researching');
    await vi.advanceTimersByTimeAsync(20_000);

    expect(storedStatus).toBe('awaiting_user');
    expect(click).toHaveBeenCalledTimes(3);
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'content:state', status: 'manual_required', reason: 'research_timeout',
    }));
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:state', status: 'researching' }));
  });

  it('preserves the per-plan retry limit across replacement elements', async () => {
    response('A research plan is ready for approval.');
    const firstPlan = planButton();
    const firstClick = vi.fn();
    firstPlan.addEventListener('click', firstClick);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    expect(firstClick).toHaveBeenCalledTimes(1);

    firstPlan.remove();
    const replacementPlan = planButton();
    const replacementClick = vi.fn();
    replacementPlan.addEventListener('click', replacementClick);
    await vi.advanceTimersByTimeAsync(6000);
    expect(firstClick).toHaveBeenCalledTimes(1);
    expect(replacementClick).toHaveBeenCalledTimes(2);
  });

  it('carries the three-click budget across repeated re-renders without a response root', async () => {
    const first = planButton();
    const clicks = vi.fn();
    first.addEventListener('click', clicks);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    for (let index = 0; index < 12; index += 1) {
      document.querySelector('[aria-label="Start research"]')!.remove();
      const replacement = planButton();
      replacement.addEventListener('click', clicks);
      await vi.advanceTimersByTimeAsync(1100);
    }

    expect(clicks).toHaveBeenCalledTimes(3);
    expect(storedStatus).toBe('awaiting_user');
  });

  it('does not confirm approval after a transient hidden plan control', async () => {
    response('A research plan is ready for approval.');
    const plan = planButton();
    const clicks = vi.fn();
    plan.addEventListener('click', clicks);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    expect(clicks).toHaveBeenCalledTimes(1);

    plan.style.display = 'none';
    await vi.advanceTimersByTimeAsync(2000);
    plan.style.display = 'block';
    await vi.advanceTimersByTimeAsync(6000);
    expect(storedStatus).toBe('awaiting_user');
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:state', status: 'researching' }));

    plan.remove();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(storedStatus).toBe('researching');
  });

  it('keeps only initial and latest guards without rebuilding unchanged plan snapshots', async () => {
    response('A research plan is ready for approval.');
    planButton();
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    const initialBuilds = planDebug.planSnapshotBuildCount();
    await vi.advanceTimersByTimeAsync(6000);
    expect(planDebug.planSnapshotBuildCount()).toBe(initialBuilds);

    for (let index = 0; index < 30; index += 1) {
      document.querySelector('p')!.textContent = `A research plan is ready for approval. Step ${index}.`;
      await vi.advanceTimersByTimeAsync(300);
      expect(planDebug.planGuardCount()).toBeLessThanOrEqual(2);
    }
    expect(planDebug.planSnapshotBuildCount()).toBeGreaterThan(initialBuilds);
    expect(planDebug.planGuardCount()).toBeLessThanOrEqual(2);
  });

  it('grants a fresh interval only after the plan disappears and verified progress begins', async () => {
    response('A research plan is ready for approval.');
    const plan = planButton();
    await start('manual_required', true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:state', status: 'researching' }));

    const resumedAt = Date.now();
    plan.remove();
    document.querySelector('p')!.textContent = 'Researching the requested topic now…';
    await vi.advanceTimersByTimeAsync(2000);

    const resumed = messages.find((message) => message.type === 'content:state' && message.status === 'researching');
    expect(resumed).toMatchObject({ submittedAt: expect.any(Number) });
    expect((resumed as Extract<RuntimeRequest, { type: 'content:state' }>).submittedAt).toBeGreaterThanOrEqual(resumedAt);
    expect(researchTimedOutAt).toBeUndefined();
  });

  it('starts research when an observed plan is removed without a streaming indicator', async () => {
    response('A research plan is ready for approval.');
    const plan = planButton();
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);

    const resumedAt = Date.now();
    plan.remove();
    await vi.advanceTimersByTimeAsync(10_000);

    const resumed = messages.find((message) => message.type === 'content:state' && message.status === 'researching');
    expect(resumed).toMatchObject({ submittedAt: expect.any(Number) });
    expect((resumed as Extract<RuntimeRequest, { type: 'content:state' }>).submittedAt).toBeGreaterThanOrEqual(resumedAt);
  });

  it('confirms plan approval from new research activity even if the plan control remains mounted', async () => {
    response('A research plan is ready for approval.');
    const plan = planButton();
    const click = vi.fn();
    plan.addEventListener('click', click);
    await start('manual_required');
    await vi.advanceTimersByTimeAsync(500);
    expect(click).toHaveBeenCalledTimes(1);

    document.body.insertAdjacentHTML('beforeend', '<span style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    expect(storedStatus).toBe('researching');
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('never captures the recorded plan after one progress tick confirms approval', async () => {
    response(`A research plan is ready for approval. ${'Detailed proposed research step. '.repeat(45)}`);
    planButton();
    await start('manual_required');
    await vi.advanceTimersByTimeAsync(500);

    document.body.insertAdjacentHTML('beforeend', '<span id="progress" style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector('#progress')!.remove();
    document.querySelector('p')!.textContent = document.querySelector('p')!.textContent!.replace('approval', 'review');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(storedStatus).toBe('researching');
    expect(captures()).toHaveLength(0);
  });

  it('keeps the plan guard when its response is briefly hidden and then shown again', async () => {
    response(`A research plan is ready for approval. ${'Detailed proposed research step. '.repeat(45)}`);
    const plan = planButton();
    await start('manual_required');
    await vi.advanceTimersByTimeAsync(500);
    document.body.insertAdjacentHTML('beforeend', '<span id="progress" style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector('#progress')!.remove();

    const root = document.querySelector<HTMLElement>('model-response')!;
    root.style.display = 'none';
    await vi.advanceTimersByTimeAsync(2500);
    expect(planDebug.planGuardCount()).toBeGreaterThan(0);
    plan.remove();
    root.style.display = '';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(captures()).toHaveLength(0);
  });

  it('captures a report that replaces a guarded plan in the same response root', async () => {
    response(`A research plan is ready for approval. ${'Detailed proposed research step. '.repeat(45)}`);
    planButton();
    await start('manual_required');
    await vi.advanceTimersByTimeAsync(500);

    document.body.insertAdjacentHTML('beforeend', '<span id="progress" style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector('#progress')!.remove();
    document.querySelector('p')!.textContent = `Completed report. ${'Evidence and analysis support the final conclusion. '.repeat(35)}`;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(captures()).toContainEqual(expect.objectContaining({
      type: 'content:capture', domMarkdown: expect.stringContaining('Completed report.'),
    }));
  });

  it('treats a revised plan in a new response as a fresh approval episode and guards it', async () => {
    response(`First research plan. ${'Proposed first research step. '.repeat(45)}`);
    const firstPlan = planButton();
    const firstClick = vi.fn();
    firstPlan.addEventListener('click', firstClick);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    expect(firstClick).toHaveBeenCalledTimes(1);

    document.body.insertAdjacentHTML('beforeend', '<span id="progress" style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    expect(storedStatus).toBe('researching');

    document.body.innerHTML = `<model-response style="position:fixed"><p>Revised research plan. ${'Changed proposed research step. '.repeat(45)}</p></model-response>`;
    const revisedPlan = planButton();
    const revisedClick = vi.fn();
    revisedPlan.addEventListener('click', revisedClick);
    await vi.advanceTimersByTimeAsync(2000);

    expect(revisedClick).toHaveBeenCalled();
    expect(captures()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(revisedClick).toHaveBeenCalledTimes(3);
    expect(captures()).toHaveLength(0);
  });

  it('selects a newly mounted approval control when the old control remains beside a revised response', async () => {
    response('First research plan is ready for approval.');
    const oldPlan = planButton();
    const oldClicks = vi.fn();
    oldPlan.addEventListener('click', oldClicks);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    document.body.insertAdjacentHTML('beforeend', '<span id="progress" style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector('#progress')!.remove();

    document.body.insertAdjacentHTML('beforeend', '<model-response style="position:fixed"><p>Revised research plan with new proposed steps.</p></model-response>');
    const newPlan = planButton();
    const newClicks = vi.fn();
    newPlan.addEventListener('click', newClicks);
    await vi.advanceTimersByTimeAsync(2000);

    expect(oldPlan.isConnected).toBe(true);
    expect(oldClicks).toHaveBeenCalledTimes(1);
    expect(newClicks).toHaveBeenCalled();
    expect(captures()).toHaveLength(0);
  });

  it('starts a new logical episode for a new response and control before the old plan confirms', async () => {
    response('First research plan is ready for approval.');
    const first = planButton();
    const firstClicks = vi.fn();
    first.addEventListener('click', firstClicks);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    expect(firstClicks).toHaveBeenCalledTimes(1);

    document.body.insertAdjacentHTML('beforeend', '<model-response style="position:fixed"><p>Revised research plan with new proposed steps.</p></model-response>');
    const revised = planButton();
    const revisedClicks = vi.fn();
    revised.addEventListener('click', revisedClicks);
    await vi.advanceTimersByTimeAsync(1500);

    expect(firstClicks).toHaveBeenCalledTimes(1);
    expect(revisedClicks).toHaveBeenCalled();
    expect(captures()).toHaveLength(0);
  });

  it('requires manual approval for a revised plan that reuses the old control', async () => {
    response('First research plan is ready for approval.');
    const stalePlan = planButton();
    const clicks = vi.fn();
    stalePlan.addEventListener('click', clicks);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    expect(clicks).toHaveBeenCalledTimes(1);
    document.body.insertAdjacentHTML('beforeend', '<span style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    expect(storedStatus).toBe('researching');

    document.body.insertAdjacentHTML('beforeend', '<model-response style="position:fixed"><p>Revised research plan with changed proposed research steps.</p></model-response>');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(stalePlan.isConnected).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(storedStatus).toBe('awaiting_user');
    expect(captures()).toHaveLength(0);

    document.querySelector('span')!.remove();
    const revisedResponse = document.querySelectorAll('model-response').item(1);
    revisedResponse.querySelector('p')!.textContent = `Completed report. ${'Evidence and analysis support the conclusion. '.repeat(35)}`;
    revisedResponse.insertAdjacentHTML('beforeend', '<button style="position:fixed" aria-label="Copy response">Copy</button>');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(captures()).toContainEqual(expect.objectContaining({ type: 'content:capture', domMarkdown: expect.stringContaining('Completed report.') }));
  });

  it('captures a new report beside a stale plan control without another approval click', async () => {
    response('First research plan is ready for approval.');
    const stalePlan = planButton();
    const clicks = vi.fn();
    stalePlan.addEventListener('click', clicks);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    document.body.insertAdjacentHTML('beforeend', '<span id="progress" style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector('#progress')!.remove();

    document.body.insertAdjacentHTML('beforeend', `<model-response style="position:fixed"><p>Completed report. ${'Evidence and analysis support the conclusion. '.repeat(35)}</p><button style="position:fixed" aria-label="Copy response">Copy</button></model-response>`);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(stalePlan.isConnected).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(captures()).toContainEqual(expect.objectContaining({
      type: 'content:capture', domMarkdown: expect.stringContaining('Completed report.'),
    }));
  });

  it('captures a long stable report that mentions a research plan beside a stale control', async () => {
    response('First research plan is ready for approval.');
    const stalePlan = planButton();
    const clicks = vi.fn();
    stalePlan.addEventListener('click', clicks);
    await start('awaiting_user');
    await vi.advanceTimersByTimeAsync(500);
    document.body.insertAdjacentHTML('beforeend', '<span id="progress" style="position:fixed">Researching · 1 source</span>');
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector('#progress')!.remove();

    document.body.insertAdjacentHTML('beforeend', `<model-response style="position:fixed"><p>The research plan informed this completed report. ${'Evidence and analysis support the conclusion. '.repeat(35)}</p></model-response>`);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(stalePlan.isConnected).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(storedStatus).not.toBe('awaiting_user');
    expect(captures()).toContainEqual(expect.objectContaining({ type: 'content:capture',
      domMarkdown: expect.stringContaining('completed report.') }));
  });

  it('still times out when an observed plan control becomes hidden but remains connected', async () => {
    response('A research plan is ready for approval.');
    const plan = planButton();
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(500);
    plan.style.display = 'none';

    await vi.advanceTimersByTimeAsync(45 * 60 * 1000 + 8000);

    expect(plan.isConnected).toBe(true);
    expect(storedStatus).toBe('manual_required');
    expect(messages.filter((message) => message.type === 'content:state' && message.reason === 'research_timeout')).toHaveLength(1);
  });

  it('prioritizes a page-level quota notice over simultaneous streaming and plan controls', async () => {
    response('A partial response that must not hide the terminal page notice.');
    const plan = planButton();
    const click = vi.fn();
    plan.addEventListener('click', click);
    document.body.insertAdjacentHTML('beforeend', `
      <button style="position:fixed" aria-label="Stop response"></button>
      <span role="alert" style="position:fixed">Your deep research limit has been reached.</span>
    `);
    await start('researching');
    await vi.advanceTimersByTimeAsync(2000);

    expect(storedStatus).toBe('quota_exhausted');
    expect(click).not.toHaveBeenCalled();
  });

  it('leaves awaiting-user state when a plain-text progress indicator appears', async () => {
    await start('awaiting_user');
    const resumedAt = Date.now();
    document.body.innerHTML = '<span style="position:fixed">Researching · 23 sources</span>';
    await vi.advanceTimersByTimeAsync(2000);

    expect(storedStatus).toBe('researching');
    expect(submittedAt).toBeGreaterThanOrEqual(resumedAt);
  });

  it('uses a progress-pill state change to recover a hydrated timeout without a response root', async () => {
    document.body.innerHTML = '<button style="position:fixed">Researching · 23 sources</button>';
    await start('manual_required', true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(storedStatus).toBe('manual_required');

    const resumedAt = Date.now();
    document.querySelector('button')!.textContent = 'Researching · 24 sources';
    await vi.advanceTimersByTimeAsync(2000);
    expect(storedStatus).toBe('researching');
    expect(submittedAt).toBeGreaterThanOrEqual(resumedAt);
  });

  it('does not treat a ticking plain duration suffix as resumed activity', async () => {
    document.body.innerHTML = '<button style="position:fixed">Researching 44m 59s</button>';
    await start('manual_required', true);
    await vi.advanceTimersByTimeAsync(2000);

    for (let second = 58; second >= 50; second -= 1) {
      document.querySelector('button')!.textContent = `Researching 44m ${second}s`;
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(storedStatus).toBe('manual_required');
    expect(messages).not.toContainEqual(expect.objectContaining({ type: 'content:state', status: 'researching' }));
    expect(messages.filter((message) => message.type === 'content:state' && message.reason === 'research_timeout')).toHaveLength(0);
  });
});

describe('Gemini report panel', () => {
  const answerWithCard = (id: string) => `<model-response style="position:fixed"><p>Your report is ready.</p>
    <immersive-entry-chip><gem-processing-card id="${id}" class="completed"><span class="card-title">Shared title</span></gem-processing-card></immersive-entry-chip></model-response>`;
  const panel = (text: string, sources: string, id = '') => {
    document.querySelector('deep-research-immersive-panel')?.remove();
    document.body.insertAdjacentHTML('beforeend', `<deep-research-immersive-panel id="${id}"><h2>Shared title</h2>
      <div id="extended-response-markdown-content" aria-busy="false"><h1>Shared title</h1><p>${text}</p></div>
      <deep-research-source-lists><div data-test-id="used-sources-button"><button aria-expanded="false">Sources used</button></div>
      <div class="used-sources">${sources}</div></deep-research-source-lists></deep-research-immersive-panel>`);
  };
  const link = '<a href="https://example.com/used">Used study</a>';

  it.each(['manual export', 'automatic capture'])('waits for the latest same-title card during %s', async (path) => {
    document.body.innerHTML = answerWithCard('first') + answerWithCard('second');
    panel('Findings of the older report.', '<a href="https://example.com/older">Older source</a>', 'older-panel');
    const target = document.querySelector('#second')!;
    target.setAttribute('aria-controls', 'latest-panel');
    target.addEventListener('click', () => {
      setTimeout(() => panel('Delayed findings of the older report.', '<a href="https://example.com/older">Older source</a>', 'older-panel'), 900);
      setTimeout(() => panel('Findings of the latest report.', link, 'latest-panel'), 2300);
    });
    const response = path === 'manual export' ? listener({ type: 'capture:dom-current', provider: 'gemini' }) : undefined;
    if (!response) await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(response ? await response : captures()[0]).toMatchObject({
      domMarkdown: expect.stringContaining('Findings of the latest report.'), domCitations: [{ url: 'https://example.com/used' }],
    });
  });

  it('delivers a short verified fallback when the completed card never opens', async () => {
    document.body.innerHTML = answerWithCard('only');
    const click = vi.fn();
    document.querySelector('#only')!.addEventListener('click', click);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(40_000);
    expect(click).toHaveBeenCalledTimes(3);
    expect(captures()).toHaveLength(1);
    expect(captures()[0]).toMatchObject({
      domOnly: true, copyControlObserved: false,
      domMarkdown: expect.stringContaining('Your report is ready.'),
      sourceWarnings: [expect.stringContaining('full report did not open')],
    });
  });

  it('shares the panel between overlapping automatic capture and manual export', async () => {
    document.body.innerHTML = answerWithCard('first') + answerWithCard('second');
    panel('Findings of the older report.', link, 'older-panel');
    const target = document.querySelector('#second')!;
    target.setAttribute('aria-controls', 'latest-panel');
    const open = vi.fn(() => setTimeout(() => panel('Findings of the latest report.', link, 'latest-panel'), 2000));
    target.addEventListener('click', open);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(4300);
    expect(open).toHaveBeenCalledTimes(1);
    const exported = listener({ type: 'capture:dom-current', provider: 'gemini' });
    await vi.advanceTimersByTimeAsync(7_000);
    const latest = expect.objectContaining({ domMarkdown: expect.stringContaining('Findings of the latest report.') });
    expect(await exported).toEqual(latest);
    expect(captures()).toEqual([latest]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not switch to an earlier card to verify an unlinked same-title report', async () => {
    document.body.innerHTML = answerWithCard('first') + answerWithCard('second');
    panel('Findings of the latest report.', link);
    const earlier = vi.fn(() => setTimeout(() => panel('Findings of the older report.', link), 1200));
    document.querySelector('#first')!.addEventListener('click', earlier);
    const response = listener({ type: 'capture:dom-current', provider: 'gemini' });
    const rejected = expect(response).rejects.toThrow('could not be verified');
    await vi.advanceTimersByTimeAsync(6000);
    await rejected;
    expect(earlier).not.toHaveBeenCalled();
  });

  it('saves the reply with a warning when a same-title report cannot be verified', async () => {
    document.body.innerHTML = answerWithCard('first') + answerWithCard('second');
    panel('Findings of the older report.', link, 'older-panel');
    const earlier = vi.fn();
    document.querySelector('#first')!.addEventListener('click', earlier);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(40_000);
    expect(earlier).not.toHaveBeenCalled();
    expect(captures()).toEqual([expect.objectContaining({
      domOnly: true,
      domMarkdown: expect.stringContaining('Your report is ready.'),
      sourceWarnings: [expect.stringContaining('same title')],
    })]);
    expect((captures()[0] as { domMarkdown: string }).domMarkdown).not.toContain('older report');
    // The run finishes with what it has. It does not wait for a selection it could never verify.
    expect(storedStatus).toBe('researching');
  });

  it('falls back to the reply when a uniquely titled report keeps closing while its sources load', async () => {
    document.body.innerHTML = answerWithCard('only');
    document.querySelector('#only')!.addEventListener('click', () => {
      panel('The full research findings are in this panel.', '');
      setTimeout(() => document.querySelector('deep-research-immersive-panel')?.remove(), 1000);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(40_000);
    expect(captures()).toEqual([expect.objectContaining({
      domOnly: true,
      domMarkdown: expect.stringContaining('Your report is ready.'),
      sourceWarnings: [expect.stringContaining('full report did not open')],
    })]);
    expect(storedStatus).toBe('researching');
  });

  it('reads a newly opened report by title once a same-title card has left the page', async () => {
    document.body.innerHTML = answerWithCard('first') + answerWithCard('second');
    document.querySelector('#second')!.addEventListener('click', () => {
      if (!document.querySelector('#first')) panel('Findings of the latest report.', link);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(captures()).toHaveLength(0);
    document.querySelector('#first')!.closest('model-response')!.remove();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(captures()).toEqual([expect.objectContaining({
      domMarkdown: expect.stringContaining('Findings of the latest report.'), domCitations: [expect.objectContaining({ url: 'https://example.com/used' })],
    })]);
  });

  it.each([['has only a title', false], ['shares a panel link', true]])('keeps the older panel unverified when it %s and its card is removed', async (_name, sharedLink) => {
    document.body.innerHTML = answerWithCard('first') + answerWithCard('second');
    panel('Findings of the older report.', '<a href="https://example.com/older">Older source</a>', 'older-panel');
    if (sharedLink) {
      for (const card of document.querySelectorAll('gem-processing-card')) card.setAttribute('aria-controls', 'older-panel');
    }
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(captures()).toHaveLength(0);
    document.querySelector('#first')!.closest('model-response')!.remove();

    const exported = expect(listener({ type: 'capture:dom-current', provider: 'gemini' })).rejects.toThrow('could not be verified');
    await vi.advanceTimersByTimeAsync(40_000);
    await exported;
    expect(captures()).toEqual([expect.objectContaining({
      domMarkdown: expect.stringContaining('Your report is ready.'),
      domCitations: [],
      sourceWarnings: [expect.stringContaining('same title')],
    })]);
  });

  it.each([
    ['a unique title', false, false],
    ['a same-title card that names its panel', true, false],
    ['a same-title card that names its panel before the heading loads', true, true],
  ])('waits for a loading panel of %s without clicking the card', async (_name, sameTitle, lateHeading) => {
    document.body.innerHTML = (sameTitle ? answerWithCard('first') : '') + answerWithCard('second');
    panel('The full research findings are in this panel.', link, 'latest-panel');
    const card = document.querySelector('#second')!;
    card.setAttribute('aria-controls', 'latest-panel');
    const opened = document.querySelector('#latest-panel')!;
    const heading = opened.querySelector('h2')!;
    if (lateHeading) heading.textContent = '';
    const click = vi.fn(() => opened.remove());
    card.addEventListener('click', click);
    const body = document.querySelector('#extended-response-markdown-content')!;
    body.setAttribute('aria-busy', 'true');
    setTimeout(() => {
      heading.textContent = 'Shared title';
      body.setAttribute('aria-busy', 'false');
    }, 6000);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(click).not.toHaveBeenCalled();
    expect(captures()).toEqual([expect.objectContaining({ domMarkdown: expect.stringContaining('full research findings') })]);
  });

  it('reads an open panel by its unique title when the card’s link names something else', async () => {
    document.body.innerHTML = answerWithCard('only');
    panel('The full research findings are in this panel.', link, 'report-panel');
    const card = document.querySelector('#only')!;
    card.insertAdjacentHTML('beforeend', '<button aria-controls="card-menu" aria-label="More options"></button>');
    const click = vi.fn(() => document.querySelector('#report-panel')!.remove());
    card.addEventListener('click', click);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(click).not.toHaveBeenCalled();
    expect(captures()).toEqual([expect.objectContaining({ domMarkdown: expect.stringContaining('full research findings') })]);
  });

  it('opens its card when the linked panel shows another report', async () => {
    document.body.innerHTML = answerWithCard('only');
    panel('Findings of another report.', '<a href="https://example.com/other">Other source</a>', 'shared-panel');
    document.querySelector('#shared-panel h2')!.textContent = 'Another title';
    const card = document.querySelector('#only')!;
    card.setAttribute('aria-controls', 'shared-panel');
    const click = vi.fn(() => panel('Findings of this report.', link, 'shared-panel'));
    card.addEventListener('click', click);
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(click).toHaveBeenCalledTimes(1);
    expect(captures()).toEqual([expect.objectContaining({
      domMarkdown: expect.stringContaining('Findings of this report.'), domCitations: [expect.objectContaining({ url: 'https://example.com/used' })],
    })]);
  });

  it.each([
    ['waits for a slow source list', 3_000, [expect.objectContaining({ url: 'https://example.com/used' })], undefined],
    ['warns when the source list stays empty', undefined, [], [expect.stringContaining('source list did not load')]],
  ])('%s', async (_name, delay, domCitations, sourceWarnings) => {
    document.body.innerHTML = answerWithCard('only');
    document.querySelector('#only')!.addEventListener('click', () => {
      panel('The full research findings are in this panel.', '');
      if (delay) setTimeout(() => document.querySelector('.used-sources')!.insertAdjacentHTML('beforeend', link), delay);
    });
    await start('researching', false, Date.now());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(captures()).toHaveLength(1);
    expect(captures()[0]).toMatchObject({ domOnly: true, domCitations, domMarkdown: expect.stringContaining('full research findings') });
    expect((captures()[0] as { sourceWarnings?: string[] }).sourceWarnings).toEqual(sourceWarnings);
  });
});
