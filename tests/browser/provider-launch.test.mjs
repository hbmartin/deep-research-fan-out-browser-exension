import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtureDir = join(root, 'tests/fixtures/provider-launch');
const planHost = 'connector-id-dfbccc248e43b6fe7d187129e21b5ec8.web-sandbox.oaiusercontent.com';
const providers = new Map([
  ['chatgpt.com', 'chatgpt'],
  ['claude.ai', 'claude'],
  ['gemini.google.com', 'gemini'],
  ['grok.com', 'grok'],
]);
const sample = 'Compare two ways to reduce food waste at home.\nSummarize the evidence.';
const citedSearch = '\nUse live web search to investigate the question, and search X where relevant. Follow the source constraints above, cross-check key claims, and cite the sources with links.';
const query = 'Compare bicycle commuting times.\nUse two public data sources.';

async function openFixtureBrowser(t) {
  const temp = await mkdtemp(join(tmpdir(), 'fan-out-browser-test-'));
  let browser;
  let server;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
      await rm(temp, { recursive: true, force: true });
    }
  });
  const extension = join(temp, 'extension');
  await mkdir(extension);
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  execFileSync('unzip', ['-q', join(root, '.output', `deep-research-fan-out-${version}-chrome.zip`), '-d', extension]);

  // The package uses HTTPS provider origins. Route them to a private loopback fixture server.
  const key = join(temp, 'fixture.key');
  const cert = join(temp, 'fixture.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=provider-fixture'], { stdio: 'ignore' });
  const script = await readFile(join(fixtureDir, 'page.js'));
  const planMarkup = await readFile(join(fixtureDir, 'chatgpt-plan.html'));
  const markup = new Map(await Promise.all([...providers.values()].map(async (provider) => [
    provider, await readFile(join(fixtureDir, `${provider}.html`), 'utf8'),
  ])));
  let scenario = 'supported';
  let held = [];
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    if (request.headers.host === planHost) return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(planMarkup);
    const provider = providers.get(request.headers.host);
    if (!provider) return response.writeHead(404).end();
    if (request.url === '/fixture.js') return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
    if (scenario === 'stuck' && provider === 'chatgpt') return held.push(() => send(provider, response));
    send(provider, response);
  });
  const send = (provider, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
      `<!doctype html><meta charset="utf-8"><title>${provider} fixture</title>
      <style>[contenteditable] { min-height: 24px } gem-menu-item, [role=menuitemcheckbox] { display: block }</style>
      <body data-provider="${provider}" data-scenario="${scenario}">${markup.get(provider)}<script src="/fixture.js"></script></body>`,
    );
  };
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const endpoint = `127.0.0.1:${server.address().port}`;
  const hostRules = [...providers.keys(), planHost].map((host) => `MAP ${host} ${endpoint}`).concat('MAP * ~NOTFOUND').join(',');
  const executablePath = process.env.CHROMIUM_EXECUTABLE;
  browser = await chromium.launchPersistentContext(join(temp, 'profile'), {
    ...(executablePath ? { executablePath } : { channel: 'chromium' }),
    headless: true,
    args: [
      `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
      `--host-resolver-rules=${hostRules}`, '--no-proxy-server', '--ignore-certificate-errors',
    ],
  });
  browser.setDefaultTimeout(12_000);
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
  const panel = browser.pages()[0] ?? await browser.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).hostname}/sidepanel.html`);
  return {
    browser, panel, version,
    useScenario: (value) => { scenario = value; },
    releasePages: () => { for (const respond of held.splice(0)) respond(); },
  };
}

function diagnostics(panel) {
  return panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'diagnostics:read' })).diagnostics);
}

function providerTabs(browser) {
  return new Map(browser.pages().flatMap((tab) => {
    const provider = providers.get(new URL(tab.url()).hostname);
    return provider ? [[provider, tab]] : [];
  }));
}

async function readFixture(tab) {
  return tab.evaluate(() => ({
    ...window.fixtureState,
    draft: document.getElementById('prompt-textarea').innerText.replace(/\s+Deep research$/, '').trim(),
  }));
}

test('Chromium package verifies launch, previews it without Send, and traces both', { timeout: 90_000 }, async (t) => {
  const { browser, panel, version, useScenario } = await openFixtureBrowser(t);
  await panel.getByText('Local diagnostics', { exact: true }).click();
  const testStatus = panel.locator('.launch-check').getByRole('status');
  const editor = panel.getByLabel('Research query');
  await editor.fill('Unsaved side-panel draft');

  async function dryRun(provider, expectedDetail) {
    await panel.getByLabel('Provider to test').selectOption(provider);
    await panel.getByRole('button', { name: 'Test provider setup' }).click();
    await testStatus.filter({ hasText: expectedDetail }).waitFor();
    const checkId = (await testStatus.innerText()).match(/Check ([a-f0-9]{8})/)[1];
    const tab = providerTabs(browser).get(provider);
    assert.ok(tab, `Expected a new ${provider} test tab`);
    const trace = (await diagnostics(panel)).events.filter((event) => event.launch?.checkId === checkId);
    const state = await readFixture(tab);
    assert.deepEqual(state.sent, [], `Dry run must never send on ${provider}`);
    assert.ok(trace.every((event) => event.provider === provider && !event.runId));
    assert.ok(trace.some((event) => event.launch.adapterVersion.startsWith(provider + '@')));
    await tab.close();
    return { state, trace };
  }

  for (const provider of providers.values()) {
    const { state, trace } = await dryRun(provider, 'Stopped before Send');
    assert.equal(state.mode, true);
    assert.equal(state.draft, sample);
    assert.equal(state.paste, provider === 'chatgpt' ? 0 : 1);
    assert.equal(state.voice, 0);
    assert.equal(trace.at(-1).launch.outcome, provider === 'chatgpt' ? 'restored' : 'dry_run_ready');
    if (provider === 'chatgpt') {
      assert.deepEqual(state.picker, { model: 'Astra', level: 2 });
      assert.ok(trace.some((event) => event.launch.outcome === 'dry_run_ready'));
      assert.ok(trace.some((event) => event.launch.stage === 'modePrerequisite' && event.launch.outcome === 'confirmed'));
    }
    if (provider === 'gemini') {
      assert.ok(trace.some((event) => event.launch.stage === 'modeSubmenu' && event.launch.outcome === 'opened'));
      assert.ok(trace.some((event) => event.launch.stage === 'modeConfirmed' && event.launch.selector));
      assert.ok(trace.some((event) => event.launch.insertion === 'native' && event.launch.outcome === 'matched'));
    } else assert.ok(trace.some((event) => event.launch.stage === 'modeConfirmed' && event.launch.selector));
  }
  assert.equal(await editor.inputValue(), 'Unsaved side-panel draft');
  assert.deepEqual(await panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'runs:list' })).runs), []);

  useScenario('closing-picker');
  const reopened = await dryRun('chatgpt', 'Stopped before Send');
  assert.equal(reopened.state.mode, true);
  assert.deepEqual(reopened.state.picker, { model: 'Astra', level: 2 });

  useScenario('duplicated-sample');
  const repaired = await dryRun('chatgpt', 'Sample draft verified');
  assert.equal(repaired.state.draft, sample);
  assert.equal(repaired.state.paste, 0);
  assert.ok(repaired.trace.some((event) => event.launch.insertion === 'native' && event.launch.outcome === 'matched'));

  useScenario('changed-draft');
  const changed = await dryRun('gemini', 'Could not verify the draft');
  assert.equal(changed.state.paste, 1);
  assert.equal(changed.state.beforeInput, 0);
  assert.equal(changed.state.nativeInput, 0);
  assert.ok(changed.trace.some((event) => event.launch.insertion === 'paste' && event.launch.outcome === 'changed'));
  assert.equal(changed.trace.at(-1).launch.outcome, 'blocked');

  useScenario('existing-draft');
  const existing = await dryRun('gemini', 'The test tab already contains a draft');
  assert.equal(existing.state.draft, 'Existing draft from the account.');
  assert.equal(existing.state.opens, 0);
  assert.equal(existing.state.paste, 0);
  assert.ok(existing.trace.some((event) => event.launch.outcome === 'draft_present'));

  const useExistingDraft = panel.getByLabel('Use a synced draft when present');
  await useExistingDraft.check();
  const reused = await dryRun('gemini', 'existing draft verified. Stopped before Send.');
  assert.equal(reused.state.draft, existing.state.draft);
  assert.equal(reused.state.paste, 0);
  assert.equal(reused.state.nativeInput, 0);
  assert.ok(reused.trace.some((event) => event.launch.insertion === 'existing' && event.launch.outcome === 'matched'));
  await useExistingDraft.uncheck();

  useScenario('unavailable');
  const unavailableGrok = await dryRun('grok', 'Grok did not offer DeepSearch or a selectable Expert mode. Sample draft verified.');
  assert.equal(unavailableGrok.state.draft, sample);
  assert.ok(unavailableGrok.trace.some((event) => event.launch.stage === 'expertModel' && event.launch.outcome === 'missing'));

  useScenario('expert-fallback');
  const grokExpert = await dryRun('grok', 'Expert mode and the cited-search draft verified. Stopped before Send.');
  assert.equal(grokExpert.state.draft, sample + citedSearch);
  assert.ok(grokExpert.trace.some((event) => event.launch.stage === 'expertModel' && event.launch.outcome === 'confirmed'));

  await editor.fill(query);
  await panel.getByRole('button', { name: 'Run deep research', exact: true }).click();
  let snapshot = await diagnostics(panel);
  const completedProviders = () => new Set(snapshot.events
    .filter((event) => event.runId && event.launch?.stage === 'result' && ['submitted', 'blocked'].includes(event.launch.outcome))
    .map((event) => event.provider));
  const deadline = Date.now() + 15_000;
  while (completedProviders().size !== providers.size && Date.now() < deadline) {
    await delay(100);
    snapshot = await diagnostics(panel);
  }
  const traced = snapshot.events.filter((event) => event.runId);
  assert.equal(completedProviders().size, providers.size, `Normal launch traces were incomplete. ${JSON.stringify(traced)}`);
  for (const [provider, tab] of providerTabs(browser)) {
    const state = await readFixture(tab);
    const events = snapshot.events.filter((event) => event.runId && event.provider === provider);
    assert.equal(state.paste, provider === 'chatgpt' ? 0 : 1, `${provider} ${JSON.stringify({ state, events })}`);
    if (provider === 'gemini' || provider === 'claude') {
      assert.deepEqual(state.sent, [{ text: query, mode: true }], provider);
    } else if (provider === 'grok') {
      assert.deepEqual(state.sent, [{ text: query + citedSearch, mode: true }]);
      const runs = await panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'runs:list' })).runs);
      assert.equal(runs[0].providerRuns.grok.submittedQuery, query + citedSearch);
    } else {
      assert.deepEqual(state.sent, [], provider);
      assert.equal(state.draft, query, provider);
    }
  }
  assert.equal(providerTabs(browser).size, 4);
  assert.equal(snapshot.version, version);
  assert.match(snapshot.browserEngine, /^Chromium\//);
  assert.equal(snapshot.pending.saves, 0);

  const manualChatGpt = providerTabs(browser).get('chatgpt');
  assert.ok(manualChatGpt);
  await manualChatGpt.locator('#send').click();
  await panel.waitForFunction(async () => {
    const { runs } = await chrome.runtime.sendMessage({ type: 'runs:list' });
    const provider = runs[0]?.providerRuns?.chatgpt;
    return provider?.status === 'researching' && provider.submission === 'confirmed';
  });
  assert.deepEqual((await readFixture(manualChatGpt)).sent.map(({ text }) => text), [query]);

  for (const tab of providerTabs(browser).values()) await tab.close();
  useScenario('supported');
  await editor.fill(query);
  await panel.getByRole('button', { name: 'Run deep research', exact: true }).click();
  const tabDeadline = Date.now() + 5000;
  while (providerTabs(browser).size < providers.size && Date.now() < tabDeadline) await delay(100);
  assert.equal(providerTabs(browser).size, providers.size);
  for (const [provider, tab] of providerTabs(browser)) {
    await tab.getByRole('button', { name: 'Stop response' }).waitFor();
    assert.deepEqual((await readFixture(tab)).sent, [{ text: query, mode: true }], provider);
  }
  const exported = JSON.stringify(snapshot);
  for (const privateText of [sample.split('\n')[0], query.split('\n')[0], 'Existing draft from the account.', 'https://']) {
    assert.ok(!exported.includes(privateText), `Diagnostics retained private data matching ${privateText}`);
  }
});

test('Claude, Gemini and Grok save completed reports with sources from their live page layouts', { timeout: 45_000 }, async (t) => {
  const { panel, useScenario } = await openFixtureBrowser(t);
  useScenario('completed-reports');
  await panel.evaluate(async () => {
    const disable = { enabled: false, appendString: '', completionDebounceMs: 3000 };
    const enable = { ...disable, enabled: true };
    await chrome.storage.sync.set({ 'settings.provider.chatgpt.v1': disable, 'settings.provider.gemini.v1': enable,
      'settings.provider.claude.v1': enable, 'settings.provider.grok.v1': enable });
  });
  await panel.getByLabel('Research query').fill(query);
  await panel.getByRole('button', { name: 'Run deep research', exact: true }).click();
  const latestRun = () => panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'runs:list' })).runs?.[0]);
  const deadline = Date.now() + 30_000;
  let run = await latestRun();
  const providers = ['claude', 'gemini', 'grok'];
  while (providers.some((provider) => run?.providerRuns[provider]?.status !== 'complete') && Date.now() < deadline) {
    await delay(100);
    run = await latestRun();
  }
  for (const provider of providers) assert.equal(run?.providerRuns[provider]?.status, 'complete', JSON.stringify(run?.providerRuns[provider]));
  const captures = await panel.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-fan-out');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = database.transaction('captures').objectStore('captures').getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
    } finally { database.close(); }
  });
  const claude = captures.find((capture) => capture.title === 'Claude’s full report');
  assert.match(claude?.rawMarkdown ?? '', /complete methodology/);
  assert.doesNotMatch(claude.rawMarkdown, /brief conversation summary/);
  const grok = captures.find((capture) => capture.title === 'Grok’s finished report');
  assert.match(grok?.rawMarkdown ?? '', /cited research/);
  assert.ok(grok.citations.some((entry) => entry.url === 'https://example.com/grok-popover-source'));
  const gemini = captures.find((capture) => capture.title === 'Gemini’s full report');
  assert.match(gemini?.rawMarkdown ?? '', /full research findings/);
  assert.match(gemini.rawMarkdown, /\| Study \| Result \|\n\| --- \| --- \|/);
  assert.doesNotMatch(gemini.rawMarkdown, /brief conversation summary/);
  assert.deepEqual(gemini.citations.map((entry) => entry.url), ['https://example.com/gemini-used-source']);
});

test('ChatGPT starts the owned plan once and captures only the completed embedded report', { timeout: 45_000 }, async (t) => {
  const { browser, panel, useScenario } = await openFixtureBrowser(t);
  useScenario('plan-start');
  await panel.getByLabel('Research query').fill(query);
  await panel.getByRole('button', { name: 'Run deep research', exact: true }).click();

  const deadline = Date.now() + 8000;
  let tab = providerTabs(browser).get('chatgpt');
  while (!tab && Date.now() < deadline) {
    await delay(100);
    tab = providerTabs(browser).get('chatgpt');
  }
  assert.ok(tab, 'Expected a ChatGPT tab');
  const card = (page, index = 0) => page.locator('iframe[title="Deep research"]').nth(index)
    .contentFrame().frameLocator('iframe#root');
  try {
    await card(tab).getByRole('button', { name: 'Stop research' }).waitFor();
  } catch (error) {
    const runs = await panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'runs:list' })).runs);
    const frames = await Promise.all(tab.frames().map(async (frame) => ({
      url: frame.url(),
      controls: await frame.getByRole('button').allTextContents(),
    })));
    throw new Error(`ChatGPT plan did not start: ${JSON.stringify({ frames, provider: runs[0]?.providerRuns?.chatgpt })}`, { cause: error });
  }
  assert.equal(await card(tab).getByRole('main').getAttribute('data-starts'), '1');
  assert.deepEqual((await readFixture(tab)).sent, [{ text: query, mode: true }]);
  const chatgptRun = () => panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'runs:list' })).runs?.[0]?.providerRuns?.chatgpt);
  assert.equal((await chatgptRun())?.status, 'researching');

  // A second card with the same address replaces the first one as the run's report.
  await tab.evaluate(() => {
    const frame = document.querySelector('iframe[title="Deep research"]');
    frame.after(frame.cloneNode());
  });
  await card(tab, 1).getByRole('button', { name: /^Start/ }).waitFor();
  const unowned = await browser.newPage();
  await unowned.goto('https://chatgpt.com/c/manual-plan');
  await card(unowned).getByRole('button', { name: /^Start/ }).waitFor();
  await delay(900);
  assert.equal(await card(tab, 1).getByRole('main').getAttribute('data-starts'), '0');
  assert.equal(await card(unowned).getByRole('main').getAttribute('data-starts'), '0');

  const renderReport = (frame, { complete = true, title, sources } = {}) => frame.getByRole('main').evaluate((main, options) => {
    if (options.sources) main.dataset.sources = options.sources;
    main.dispatchEvent(new Event('fixture:render-report'));
    if (options.title) main.querySelector('h1').textContent = options.title;
    if (options.complete) main.dispatchEvent(new Event('fixture:complete-report'));
  }, { complete, title, sources });
  await renderReport(card(tab), { title: 'An older report' });
  await renderReport(card(tab, 1), { complete: false });
  await renderReport(card(unowned));
  await delay(4500);
  assert.equal((await chatgptRun())?.status, 'researching');
  assert.equal(await card(tab).getByRole('tab', { name: 'Sources' }).count(), 0);
  assert.equal(await card(unowned).getByRole('tab', { name: 'Sources' }).count(), 0);
  assert.equal((await diagnostics(panel)).events.filter((event) => event.provider === 'chatgpt' && event.event === 'capture.accept').length, 0);

  await card(tab, 1).getByRole('main').evaluate((main) => main.dispatchEvent(new Event('fixture:complete-report')));
  const captureDeadline = Date.now() + 12_000;
  let provider = await chatgptRun();
  while (provider?.status !== 'complete' && Date.now() < captureDeadline) {
    await delay(100);
    provider = await chatgptRun();
  }
  assert.equal(provider?.status, 'complete', JSON.stringify(provider));
  const capture = await panel.evaluate(async (id) => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-fan-out');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = database.transaction('captures').objectStore('captures').get(id);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
    } finally { database.close(); }
  }, provider.captureId);
  assert.equal(capture?.title, 'Bicycle commuting evidence');
  assert.equal(capture.captureMethod, 'dom_only');
  assert.match(capture.rawMarkdown, /^# Bicycle commuting evidence\n/);
  assert.match(capture.rawMarkdown, /Protected routes improved travel-time reliability/);
  assert.match(capture.rawMarkdown, /\[Transit study\]\(https:\/\/example.org\/transit-study\)/);
  assert.match(capture.rawMarkdown, /\[1\]\(https:\/\/example.org\/numbered-citation\)/);
  assert.doesNotMatch(capture.rawMarkdown, /Research completed|Proposed research plan|Export/);
  assert.deepEqual(capture.citations.map((entry) => entry.url).sort(), [
    'https://example.org/numbered-citation', 'https://example.org/transit-study',
  ]);
  assert.equal((await diagnostics(panel)).events.filter((event) => event.provider === 'chatgpt' && event.event === 'capture.accept').length, 1);

  assert.equal(provider.degraded, false);

  const download = () => panel.evaluate(async () => {
    const before = (await chrome.downloads.search({ state: 'complete' })).map(({ id }) => id);
    const runId = (await chrome.runtime.sendMessage({ type: 'runs:list' })).runs[0].id;
    const response = await chrome.runtime.sendMessage({ type: 'provider:download-current', runId, provider: 'chatgpt' });
    if (!response.ok) return response;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const [item] = (await chrome.downloads.search({ state: 'complete' })).filter(({ id }) => !before.includes(id));
      if (item) return { path: item.filename };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { error: 'The download did not finish.' };
  });
  const exported = async () => {
    const { path, error } = await download();
    assert.ok(path, error);
    return { path, text: await readFile(path, 'utf8') };
  };
  const complete = await exported();
  // With some Chromium builds, Playwright stores the file under a generated name.
  if (!complete.path.includes('playwright-artifacts')) assert.ok(complete.path.endsWith('chatgpt-bicycle-commuting-evidence.md'), complete.path);
  assert.match(complete.text, /\[1\]\(https:\/\/example.org\/numbered-citation\)/);

  // A report without its citation panel still exports, and says what is missing.
  await renderReport(card(tab, 1), { sources: 'missing' });
  const partial = (await exported()).text;
  assert.match(partial, /travel-time reliability\.\n/);
  assert.match(partial, /Source capture warning:.*1 of 1 numbered citations/);

  await renderReport(card(tab, 1), { complete: false });
  assert.match((await download()).error, /has not finished/);

  await tab.evaluate(() => document.getElementById('research').insertAdjacentHTML('beforeend',
    '<div data-message-author-role="assistant"><p>A follow-up answer about winter commuting.</p></div>'));
  assert.match((await exported()).text, /^A follow-up answer about winter commuting\./);
});

test('a run replaces leftover drafts and is not blocked by a provider that never loads', { timeout: 90_000 }, async (t) => {
  const { browser, panel, useScenario, releasePages } = await openFixtureBrowser(t);
  const startRun = async () => {
    await panel.getByLabel('Research query').fill(query);
    await panel.getByRole('button', { name: 'Run deep research', exact: true }).click();
  };
  const sent = async (names, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const tabs = providerTabs(browser);
      const states = await Promise.all(names.map(async (name) => [name, tabs.get(name) && await readFixture(tabs.get(name)).catch(() => undefined)]));
      if (states.every(([, state]) => state?.sent?.length)) return new Map(states);
      assert.ok(Date.now() < deadline, `A provider did not send the query: ${JSON.stringify(states)}`);
      await delay(200);
    }
  };
  const all = [...providers.values()];

  useScenario('leftover-draft');
  await startRun();
  for (const [name, state] of await sent(all, 30_000)) {
    assert.deepEqual(state.sent, [{ text: query, mode: true }], `${name} ${JSON.stringify(state)}`);
  }
  await Promise.all([...providerTabs(browser).values()].map((tab) => tab.close()));

  useScenario('stuck');
  await startRun();
  await sent(['claude', 'gemini', 'grok'], 30_000);
  useScenario('supported');
  releasePages();
  for (const state of (await sent(['chatgpt'], 30_000)).values()) assert.deepEqual(state.sent, [{ text: query, mode: true }]);
});

test('a sent query is kept when its page reloads or its provider is slow to start', { timeout: 90_000 }, async (t) => {
  const { browser, panel, useScenario } = await openFixtureBrowser(t);
  useScenario('late-proof');
  await panel.getByLabel('Research query').fill(query);
  await panel.getByRole('button', { name: 'Run deep research', exact: true }).click();
  const read = () => panel.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'runs:list' })).runs[0]?.providerRuns);
  const seen = new Set();
  const deadline = Date.now() + 70_000;
  for (;;) {
    const runs = await read();
    if (runs?.grok?.submission === 'attempted' && runs.grok.status === 'manual_required') seen.add('unconfirmed');
    if (['claude', 'grok'].every((name) => runs?.[name]?.submission === 'confirmed')) break;
    assert.ok(Date.now() < deadline, `A sent query was not confirmed: ${JSON.stringify(runs)}`);
    await delay(200);
  }
  const { claude, grok } = await read();
  assert.ok(seen.has('unconfirmed'), 'Grok must show its first activity only after the confirmation window.');
  assert.deepEqual([claude.status, claude.conversationKey], ['researching', 'https://claude.ai/chat/reloaded']);
  assert.deepEqual([grok.status, grok.conversationKey], ['researching', 'https://grok.com/c/slow-chat']);
  const tabs = providerTabs(browser);
  assert.deepEqual((await readFixture(tabs.get('claude'))).sent, [], 'A reloaded page must not send again.');
  assert.equal((await readFixture(tabs.get('grok'))).sent.length, 1);
});
