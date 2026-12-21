import { ADAPTERS } from '@/src/adapters';
import { CHATGPT_PLAN_MATCH, isChatGptPlanUrl } from '@/src/chatgpt-plan';
import { contentToMarkdown, createResponseSnapshot, domCitationInventory, normalizeVisibleText } from '@/src/dom-capture';
import { sendRequest, type BackgroundEvent } from '@/src/messages';
import { isVisible } from '@/src/selectors';
import type { DomCitation } from '@/src/types';

const REPORT_PAGE = '[class^="_reportPage_"], [class*=" _reportPage_"]';
const INLINE_CITATION = 'sup[data-citation-index][data-citation-interactive="true"]';

function reportIsComplete(main?: HTMLElement): main is HTMLElement {
  return Boolean(main && /^Research completed\b/i.test(main.innerText.trim())
    && [...main.querySelectorAll<HTMLElement>('button[aria-label="Export"]')].some((button) => isVisible(button)));
}

function reportSourcesTab(main: HTMLElement): HTMLButtonElement | undefined {
  return [...main.querySelectorAll<HTMLButtonElement>('button[role="tab"][aria-controls]')]
    .find((tab) => isVisible(tab) && normalizeVisibleText(tab.innerText) === 'Sources');
}

async function readNumberedCitations(main: HTMLElement, indexes: Set<string>) {
  const sources = new Map<string, { url: string; title: string }>();
  if (!indexes.size) return sources;
  if (!reportSourcesTab(main)) {
    [...main.querySelectorAll<HTMLButtonElement>('button[aria-label="Sources and activity"]')]
      .find((button) => isVisible(button))?.click();
  }
  const deadline = Date.now() + 2200;
  let selectedTab: HTMLButtonElement | undefined;
  while (main.isConnected) {
    const tab = reportSourcesTab(main);
    if (tab && tab.getAttribute('aria-selected') !== 'true' && tab !== selectedTab) {
      tab.click();
      selectedTab = tab;
    }
    const id = tab?.getAttribute('aria-controls');
    const pane = id ? main.ownerDocument.getElementById(id) : null;
    if (pane?.matches('[role="tabpanel"]') && main.contains(pane)) {
      for (const row of pane.querySelectorAll('button[aria-label^="Open source "]')) {
        const index = row.getAttribute('aria-label')?.match(/^Open source (\d+)$/)?.[1];
        const link = row.querySelector<HTMLAnchorElement>('a[href^="http"]');
        if (index && indexes.has(index) && link) sources.set(index, { url: link.href, title: normalizeVisibleText(link.innerText) });
      }
    }
    if (sources.size === indexes.size || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!sources.size) throw new Error('ChatGPT’s numbered citations did not load.');
  return sources;
}

async function readChatGptCompletedReport(main: HTMLElement) {
  if (!reportIsComplete(main)) return;
  const pages = Array.from(main.querySelectorAll<HTMLElement>(REPORT_PAGE))
    .filter((page) => isVisible(page) && !page.parentElement?.closest(REPORT_PAGE));
  const heading = pages[0]?.querySelector('h1');
  const title = heading && isVisible(heading) ? normalizeVisibleText(heading.innerText) : '';
  if (!title || !pages.some((page) => Array.from(page.querySelectorAll('p')).some((paragraph) => isVisible(paragraph) && paragraph.innerText.trim()))) return;

  const indexes = new Set(pages.flatMap((page) => [...page.querySelectorAll(INLINE_CITATION)]
    .map((marker) => marker.getAttribute('data-citation-index')!)));
  const numbered = await readNumberedCitations(main, indexes);
  if (!main.isConnected || pages.some((page) => !page.isConnected)) return;
  const snapshots = pages.map(createResponseSnapshot);
  const domCitations: DomCitation[] = [];
  const domMarkdown = snapshots.map((snapshot) => {
    for (const marker of snapshot.content.querySelectorAll(INLINE_CITATION)) {
      const index = marker.getAttribute('data-citation-index')!;
      const source = numbered.get(index);
      if (!source) continue;
      const anchor = marker.ownerDocument.createElement('a');
      anchor.href = source.url;
      anchor.textContent = index;
      marker.replaceWith(anchor);
      domCitations.push({ ...source, domOrder: domCitations.length, contextBefore: '', contextAfter: '' });
    }
    for (const citation of domCitationInventory(snapshot.root, ADAPTERS.chatgpt, snapshot)) {
      domCitations.push({ ...citation, domOrder: domCitations.length });
    }
    return contentToMarkdown(snapshot.content);
  }).join('\n\n').trim();
  if (!domMarkdown) return;
  return { title, domMarkdown, domCitations };
}

function appMain(): HTMLElement | undefined {
  const frame = document.querySelector<HTMLIFrameElement>('iframe#root');
  if (frame && isVisible(frame)) return frame.contentDocument?.querySelector('main') ?? undefined;
}

function startButton(plan?: HTMLElement): HTMLButtonElement | undefined {
  if (!plan?.querySelector('h2') || !plan.querySelector('ul, ol')) return;
  const buttons = Array.from(plan.querySelectorAll('button')).filter((button) => isVisible(button) && !button.closest('[inert]'));
  const name = (button: HTMLButtonElement) => (button.getAttribute('aria-label') || button.textContent || '').trim().replace(/\s+/g, ' ');
  if (!buttons.some((button) => name(button) === 'Edit') || !buttons.some((button) => name(button) === 'Cancel')) return;
  const starts = buttons.filter((button) => /^Start(?:\s*Plan starts in \d+ seconds?\.?)?(?:\s*\d+)?$/i.test(name(button)));
  return starts.length === 1 ? starts[0] : undefined;
}

export default defineContentScript({
  matches: [CHATGPT_PLAN_MATCH],
  allFrames: true,
  runAt: 'document_idle',
  main(ctx) {
    if (window === window.top || window.parent !== window.top || !isChatGptPlanUrl(location.href)) return;
    let reportRead: ReturnType<typeof readChatGptCompletedReport> | undefined;
    function readReportOnce() {
      const main = appMain();
      if (!main) return Promise.resolve(undefined);
      reportRead ??= readChatGptCompletedReport(main).finally(() => { reportRead = undefined; });
      return reportRead;
    }
    const readReport = (event: BackgroundEvent) => {
      if (event.type !== 'chatgpt:read-plan-report' || event.frameUrl !== location.href || ctx.isInvalid) return;
      return readReportOnce().then((report) => report ?? null);
    };
    browser.runtime.onMessage.addListener(readReport);
    ctx.onInvalidated(() => browser.runtime.onMessage.removeListener(readReport));
    let checkingStart = false;
    let checkingReport = false;
    const startTimer = ctx.setInterval(() => { void checkStart(); }, 300);
    const reportTimer = ctx.setInterval(() => { void checkReport(); }, 2_000);
    ctx.setTimeout(() => clearInterval(startTimer), 90_000);
    async function checkStart() {
      if (checkingStart || ctx.isInvalid || !startButton(appMain())) return;
      checkingStart = true;
      try {
        const response = await sendRequest({ type: 'chatgpt:check-plan-start' });
        if (response?.ok && response.chatgptPlan === 'waiting') return;
        clearInterval(startTimer);
        if (response?.ok && response.chatgptPlan === 'start' && !ctx.isInvalid) startButton(appMain())?.click();
      } catch {
        clearInterval(startTimer);
      } finally {
        checkingStart = false;
      }
    }
    async function checkReport() {
      if (checkingReport || ctx.isInvalid) return;
      if (!reportIsComplete(appMain())) return;
      checkingReport = true;
      try {
        const check = await sendRequest({ type: 'chatgpt:check-plan-report' });
        if (!check?.ok) return;
        if (check.chatgptReport === 'accepted' || check.chatgptReport === 'denied') clearInterval(reportTimer);
        if (check.chatgptReport !== 'ready' || ctx.isInvalid) return;
        const report = await readReportOnce();
        if (!report) return;
        const response = await sendRequest({ type: 'chatgpt:completed-plan-report', ...report });
        if (response?.ok && (response.chatgptReport === 'accepted' || response.chatgptReport === 'denied')) clearInterval(reportTimer);
      } catch { /* The frame or extension worker can be reloading. */ }
      finally { checkingReport = false; }
    }
    void checkStart();
    void checkReport();
  },
});
