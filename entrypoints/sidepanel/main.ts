import './style.css';
import { ADAPTERS } from '@/src/adapters';
import type { BackgroundEvent, RuntimeErrorCode } from '@/src/messages';
import { sendRequest } from '@/src/messages';
import { loadSettings, type Settings } from '@/src/settings';
import { isTerminalProviderStatus, PROVIDERS, type ProviderId, type Run } from '@/src/types';

const app = document.querySelector<HTMLElement>('#app')!;
let runs: Run[] = [];
let settings: Settings;
let notice = '';
let queryTextarea: HTMLTextAreaElement;
let previewsNode: HTMLElement | undefined;
let noticeNode: HTMLElement | undefined;
let historyNode: HTMLElement | undefined;
let snapshotVersion = 0;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, action: () => Promise<void>, kind = ''): HTMLButtonElement {
  const node = element('button', kind, label);
  node.type = 'button';
  node.addEventListener('click', async () => {
    node.disabled = true;
    try { await action(); } catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { node.disabled = false; }
  });
  return node;
}

function setNotice(message: string): void {
  notice = message;
  renderNotice();
}

function elapsed(start?: number, end?: number): string {
  if (!start) return '—';
  const seconds = Math.max(0, Math.round(((end || Date.now()) - start) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

function refreshTimers(): void {
  document.querySelectorAll<HTMLElement>('[data-start]').forEach((node) => {
    const start = Number(node.dataset.start);
    const end = node.dataset.end ? Number(node.dataset.end) : undefined;
    node.textContent = elapsed(start, end);
  });
}

async function command(
  request: Parameters<typeof sendRequest>[0],
  ignoredCodes: readonly RuntimeErrorCode[] = [],
): Promise<void> {
  const response = await sendRequest(request);
  if (!response.ok) {
    if (response.code && ignoredCodes.includes(response.code)) {
      await reload();
      return;
    }
    throw new Error(response.error);
  }
  await reload();
}

function providerRow(run: Run, provider: ProviderId): HTMLElement {
  const providerRun = run.providerRuns[provider]!;
  const row = element('li', 'provider-row');
  const summary = element('div', 'provider-summary');
  const name = element('strong', '', ADAPTERS[provider].label);
  const status = element('span', `status status-${providerRun.status}`, providerRun.status.replaceAll('_', ' '));
  const timer = element('span', 'elapsed');
  timer.dataset.start = String(providerRun.startedAt || run.createdAt);
  if (providerRun.completedAt) timer.dataset.end = String(providerRun.completedAt);
  summary.append(name, status, timer);
  row.append(summary);
  if (providerRun.statusDetail) row.append(element('p', 'detail', providerRun.statusDetail));
  if (providerRun.degraded) row.append(element('p', 'warning', 'Captured or launched through a degraded fallback.'));
  if (providerRun.saveReceipt) {
    const destination = providerRun.saveReceipt.destination === 'directory'
      ? 'Selected folder'
      : providerRun.saveReceipt.fallbackReason ? 'Downloads fallback' : 'Downloads';
    const label = providerRun.delivery && providerRun.delivery.state !== 'saved' ? 'Previous save' : 'Saved';
    const receipt = element('p', 'save-receipt', `${label} to ${destination} · ${new Date(providerRun.saveReceipt.savedAt).toLocaleString()}`);
    receipt.title = providerRun.saveReceipt.actualRelativePath ?? providerRun.saveReceipt.requestedRelativePath;
    row.append(receipt);
  }
  const file = providerRun.delivery;
  const writing = file?.state === 'queued' || file?.state === 'saving';
  if (file && file.state !== 'saved') {
    const labels = {
      queued: 'File queued', saving: 'Saving file…', failed: 'File save failed. Try saving again.',
      uncertain: 'Check whether this file was saved.', confirmed: 'File confirmed by you.',
      dismissed: 'File unverified. Automatic saving stopped.',
    };
    const message = element('p', file.state === 'failed' || file.state === 'uncertain' ? 'warning' : 'detail', labels[file.state]);
    if (file.path && file.state === 'uncertain') {
      message.append(element('span', 'file-path', `${file.destination === 'directory' ? 'Selected folder' : 'Downloads'} · ${file.path}`));
    }
    row.append(message);
  }
  const actions = element('div', 'actions');
  actions.append(button('Open', () => command({ type: 'provider:focus', runId: run.id, provider }), 'secondary'));
  if (providerRun.captureReviewPending && !providerRun.captureRecoveryInProgress) {
    row.append(element('p', 'warning', 'A retained report needs review before capture can continue.'));
    actions.append(button('Copy retained report', async () => {
      await command({ type: 'provider:copy-retained-job', runId: run.id, provider });
      setNotice(`${ADAPTERS[provider].label} retained report copied.`);
    }, 'secondary'));
    actions.append(button('Discard blocked job', async () => {
      if (!window.confirm('Discard this blocked retained report? This cannot be undone.')) return;
      await command({ type: 'provider:discard-blocked-job', runId: run.id, provider });
      setNotice(`${ADAPTERS[provider].label} blocked report discarded.`);
    }, 'danger'));
  } else if (providerRun.captureId) {
    actions.append(button('Copy', async () => {
      await command({ type: 'provider:copy', runId: run.id, provider });
      setNotice(`${ADAPTERS[provider].label} report copied.`);
    }));
  } else {
    actions.append(button('Copy current', async () => {
      await command({ type: 'provider:copy-current', runId: run.id, provider });
      setNotice(`${ADAPTERS[provider].label} current response copied.`);
    }));
    actions.append(button('Download current', async () => {
      await command({ type: 'provider:download-current', runId: run.id, provider });
      setNotice(`${ADAPTERS[provider].label} Markdown download started.`);
    }, 'secondary'));
  }
  if (providerRun.captureRecoveryInProgress) {
    row.append(element('p', 'warning', 'Retrying the retained report…'));
  } else if (providerRun.captureRecoveryPending && !providerRun.captureReviewPending) {
    actions.append(button('Retry report', () => command({ type: 'provider:retry-capture', runId: run.id, provider }), 'secondary'));
  }
  const captureActionPending = providerRun.captureReviewPending
    || providerRun.captureRecoveryPending || providerRun.captureRecoveryInProgress;
  const save = () => command({ type: 'provider:save', runId: run.id, provider, attemptId: file?.attemptId });
  if (file?.state === 'uncertain' && !providerRun.captureRecoveryInProgress) {
    const resolve = (action: 'confirm' | 'dismiss' | 'copy') => command({
      type: 'provider:resolve-save', runId: run.id, provider, attemptId: file.attemptId, action,
    });
    actions.append(
      button('I found it', () => resolve('confirm'), 'secondary'),
      button('Save another copy', () => resolve('copy')),
      button('Dismiss', () => resolve('dismiss'), 'ghost'),
    );
  } else if (isTerminalProviderStatus(providerRun.status) && !captureActionPending) {
    const again = button('Save again', save, 'secondary');
    again.disabled = writing;
    actions.append(again);
  } else if (!isTerminalProviderStatus(providerRun.status)
    && (run.completedAt === undefined || !providerRun.captureRecoveryInProgress)) {
    // Monitoring can resume after the run finished, and it still needs a way to stop.
    actions.append(button('End provider', () => command(
      { type: 'provider:end', runId: run.id, provider }, ['provider_terminal'],
    ), 'danger'));
  }
  row.append(actions);
  return row;
}

function runCard(run: Run, index: number): HTMLDetailsElement {
  const details = element('details', 'run-card');
  const providers = Object.values(run.providerRuns);
  const needsCheck = providers.filter((item) => item.delivery?.state === 'uncertain' || item.delivery?.state === 'failed').length;
  details.open = index < 2 || run.status !== 'complete' || needsCheck > 0;
  details.dataset.run = run.id;
  const summary = element('summary');
  const text = element('div');
  text.append(element('strong', '', run.query), element('span', 'run-meta', `${run.status.replaceAll('_', ' ')} · ${new Date(run.createdAt).toLocaleString()}`));
  if (providers.some((item) => item.delivery)) {
    const ready = providers.filter((item) => item.captureId).length;
    const saved = providers.filter((item) => item.delivery?.state === 'saved' || item.delivery?.state === 'confirmed').length;
    const pending = providers.filter((item) => item.delivery?.state === 'queued' || item.delivery?.state === 'saving').length;
    const counts = [`${ready} ${ready === 1 ? 'report' : 'reports'} ready`, `${saved} ${saved === 1 ? 'file' : 'files'} saved`];
    if (pending) counts.push(`${pending} saving`);
    if (needsCheck) counts.push(`${needsCheck} ${needsCheck === 1 ? 'needs' : 'need'} attention`);
    text.append(element('span', needsCheck ? 'warning' : 'detail', counts.join(' · ')));
  }
  summary.append(text);
  details.append(summary);
  const list = element('ul', 'providers');
  for (const provider of PROVIDERS) if (run.providerRuns[provider]) list.append(providerRow(run, provider));
  details.append(list);
  const actions = element('div', 'run-actions');
  if (run.status === 'complete') actions.append(button('Re-run query', () => command({ type: 'run:rerun', runId: run.id })));
  else actions.append(button('End run', () => command({ type: 'run:end', runId: run.id }), 'danger'));
  actions.append(element('span', 'run-id', `Run ${run.id.slice(0, 8)}`));
  details.append(actions);
  return details;
}

function renderPreviews(): void {
  if (!previewsNode) return;
  previewsNode.replaceChildren();
  for (const provider of PROVIDERS.filter((id) => settings.providers[id].enabled)) {
    const value = settings.providers[provider].appendString;
    const line = element('div', 'preview');
    line.append(element('strong', '', ADAPTERS[provider].label), element('span', '', value ? `+ ${value}` : 'No suffix'));
    previewsNode.append(line);
  }
}

function renderNotice(): void {
  if (noticeNode) noticeNode.textContent = notice;
}

function renderHistory(): void {
  const history = historyNode;
  if (!history) return;
  const expanded = new Map(Array.from(history.querySelectorAll('details'), (node) => [node.dataset.run, node.open]));
  history.replaceChildren(element('h2', '', runs.length ? 'Runs' : 'No runs yet'));
  if (!runs.length) history.append(element('p', 'empty', 'Start a query above or use “dr” in the address bar.'));
  runs.forEach((run, index) => {
    const card = runCard(run, index);
    card.open = expanded.get(run.id) ?? card.open;
    history.append(card);
  });
  refreshTimers();
}

function diagnosticsPanel(): HTMLElement {
  const panel = element('details', 'diagnostics');
  const output = element('pre');
  const actions = element('div', 'actions');
  const feedback = element('p', 'save-receipt');
  feedback.setAttribute('role', 'status');
  let snapshot = '';
  let generation = 0;
  const refresh = async () => {
    const versionRequested = ++generation;
    feedback.textContent = '';
    const result = await sendRequest({ type: 'diagnostics:read' });
    if (versionRequested !== generation) return;
    if (!result.ok || !result.diagnostics) throw new Error('Could not read diagnostics.');
    const { events, pending, saves, version, databaseVersion, browserEngine } = result.diagnostics;
    snapshot = JSON.stringify(result.diagnostics, null, 2);
    const lines = [...events].reverse().map((event) => {
      const stamp = new Date(event.at).toISOString().slice(5, 19).replace('T', ' ');
      if (event.launch) {
        const { checkId, adapterVersion, stage, outcome, insertion, selector, elapsedMs } = event.launch;
        const context = [stamp, checkId ? `Check ${checkId}` : event.runId, adapterVersion].filter(Boolean).join('  ');
        return context + '\n' + [stage, outcome, insertion, selector, elapsedMs === undefined ? undefined : `${elapsedMs} ms`].filter(Boolean).join('  ');
      }
      const details = [event.event, event.error, event.attemptId, event.destination, event.reason, event.method,
        event.attempt && `try ${event.attempt}`, event.elapsedMs !== undefined && `${event.elapsedMs} ms`];
      return [stamp, event.runId, event.provider].filter(Boolean).join('  ') + '\n' + details.filter(Boolean).join('  ');
    });
    output.textContent = [
      [`Extension ${version} · Database ${databaseVersion}`, browserEngine].filter(Boolean).join(' · '),
      `Captures  ${pending.queued} queued · ${pending.leased} leased · ${pending.paused} paused · ${pending.orphaned} orphaned`,
      `Files  ${pending.saves} pending`,
      ...saves.map((job) => `${job.runId}  ${job.provider}  ${job.attemptId}  ${job.state}  ${Math.round(job.ageMs / 1000)}s`),
      '', 'Recent events · UTC', lines.join('\n\n') || 'No events yet.',
    ].join('\n');
  };
  actions.append(
    button('Refresh', refresh, 'secondary'),
    button('Copy diagnostics', async () => {
      await refresh();
      if (!snapshot) return;
      try {
        await navigator.clipboard.writeText(snapshot);
        feedback.textContent = 'Diagnostics copied.';
      } catch {
        feedback.textContent = 'Clipboard unavailable. Select the log below to copy it manually.';
      }
    }, 'secondary'),
    button('Clear log', async () => {
      const result = await sendRequest({ type: 'diagnostics:clear' });
      if (!result.ok) throw new Error(result.error);
      snapshot = '';
      output.textContent = '';
      await refresh();
      feedback.textContent = 'Log cleared.';
    }, 'ghost'),
  );
  const check = element('div', 'launch-check');
  const label = element('label', '', 'Provider to test');
  label.htmlFor = 'launch-check-provider';
  const select = element('select');
  select.id = label.htmlFor;
  for (const provider of PROVIDERS) {
    const option = element('option', '', ADAPTERS[provider].label);
    option.value = provider;
    select.append(option);
  }
  const checkStatus = element('p', 'detail');
  checkStatus.setAttribute('role', 'status');
  const checkActions = element('div', 'actions');
  const existingDraft = element('input');
  existingDraft.type = 'checkbox';
  const draftLabel = element('label', 'hint');
  draftLabel.append(existingDraft, ' Use a synced draft when present');
  const test = button('Test provider setup', async () => {
    const provider = select.value as ProviderId;
    checkActions.replaceChildren();
    checkStatus.textContent = `Testing ${ADAPTERS[provider].label} in a new tab…`;
    select.disabled = true;
    existingDraft.disabled = true;
    try {
      const result = await sendRequest({ type: 'diagnostics:check-launch', provider, useExistingDraft: existingDraft.checked });
      if (!result.ok) throw new Error(result.error);
      if (!result.launchCheck) throw new Error('The provider did not return a launch check.');
      const { checkId, tabId, detail } = result.launchCheck;
      checkStatus.textContent = `${ADAPTERS[provider].label} · Check ${checkId} · ${detail}`;
      if (tabId !== undefined) checkActions.append(button('Open test tab', async () => {
        await browser.tabs.update(tabId, { active: true });
      }, 'secondary'));
      await refresh().catch(() => setNotice('Could not refresh diagnostics.'));
    } catch (error) {
      checkStatus.textContent = error instanceof Error ? error.message : 'Could not check provider setup.';
    } finally {
      select.disabled = false;
      existingDraft.disabled = false;
    }
  }, 'secondary');
  const controls = element('div', 'actions');
  controls.append(select, test);
  check.append(label, controls, draftLabel, element('p', 'hint', 'Prepares the draft in a new tab and stops before Send.'), checkStatus, checkActions);
  panel.append(element('summary', '', 'Local diagnostics'),
    element('p', 'hint', 'The last 200 events stay in this browser. Match a run ID above to the events below. Queries, report text, paths and clipboard contents are excluded.'),
    check, actions, feedback, output);
  panel.addEventListener('toggle', () => {
    if (panel.open) void refresh().catch(() => setNotice('Could not read diagnostics.'));
  });
  return panel;
}

function renderShell(): void {
  app.replaceChildren();
  const header = element('header');
  const heading = element('div');
  heading.append(element('p', 'eyebrow', 'Research workspace'), element('h1', '', 'Deep Research Fan-Out'));
  const options = button('Options', async () => { await browser.runtime.openOptionsPage(); }, 'ghost');
  header.append(heading, options);

  const launch = element('section', 'launch');
  const label = element('label', '', 'Research query');
  label.htmlFor = 'query';
  queryTextarea = element('textarea') as HTMLTextAreaElement;
  queryTextarea.id = 'query';
  queryTextarea.rows = 6;
  queryTextarea.placeholder = 'What should all configured providers research?';
  previewsNode = element('div', 'previews');
  renderPreviews();
  const runButton = button('Run deep research', async () => {
    const response = await sendRequest({ type: 'run:start', query: queryTextarea.value });
    if (!response.ok) throw new Error(response.error);
    queryTextarea.value = '';
    await reload();
  });
  runButton.classList.add('primary', 'run-button');
  launch.append(label, queryTextarea, element('p', 'hint', 'The provider suffixes below are appended after your query.'), previewsNode, runButton);

  noticeNode = element('p', 'notice', notice);
  noticeNode.id = 'notice';
  noticeNode.setAttribute('role', 'status');
  noticeNode.setAttribute('aria-live', 'polite');
  historyNode = element('section', 'history');
  app.append(header, launch, noticeNode, historyNode, diagnosticsPanel());
  renderHistory();
}

async function reload(): Promise<void> {
  const version = ++snapshotVersion;
  const response = await sendRequest({ type: 'runs:list' });
  if (snapshotVersion !== version) return;
  if (!response.ok) return setNotice(response.error);
  runs = response.runs ?? [];
  renderHistory();
}

browser.runtime.onMessage.addListener((event: BackgroundEvent) => {
  if (event.type !== 'runs:changed') return;
  snapshotVersion++;
  runs = event.runs;
  if (!settings) return;
  renderHistory();
});

browser.storage.onChanged.addListener((_changes, areaName) => {
  if (areaName !== 'sync') return;
  void loadSettings().then((value) => { settings = value; renderPreviews(); });
});

async function initialize(): Promise<void> {
  settings = await loadSettings();
  renderShell();
  await reload();
  window.setInterval(refreshTimers, 1000);
}

void initialize().catch((error) => setNotice(error instanceof Error ? error.message : String(error)));
