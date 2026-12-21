import { ADAPTERS } from '@/src/adapters';
import { CHATGPT_PLAN_MATCH, isChatGptPlanUrl } from '@/src/chatgpt-plan';
import { contentToMarkdown, createResponseSnapshot, domCitationInventory, normalizeVisibleText } from '@/src/dom-capture';
import { sendRequest } from '@/src/messages';
import { isVisible } from '@/src/selectors';

const REPORT_PAGE = '[class^="_reportPage_"], [class*=" _reportPage_"]';

function readChatGptCompletedReport(main: HTMLElement) {
  const exportButton = main.querySelector<HTMLButtonElement>('button[aria-label="Export"]');
  if (!exportButton || !isVisible(exportButton) || !/^Research completed\b/i.test(main.innerText.trim())) return;
  const pages = Array.from(main.querySelectorAll<HTMLElement>(REPORT_PAGE))
    .filter((page) => isVisible(page) && !page.parentElement?.closest(REPORT_PAGE));
  const heading = pages[0]?.querySelector('h1');
  const title = heading && isVisible(heading) ? normalizeVisibleText(heading.innerText) : '';
  if (!title || !pages.some((page) => Array.from(page.querySelectorAll('p')).some((paragraph) => isVisible(paragraph) && paragraph.innerText.trim()))) return;

  const snapshots = pages.map(createResponseSnapshot);
  const domMarkdown = snapshots.map(({ content }) => contentToMarkdown(content)).join('\n\n').trim();
  if (!domMarkdown) return;
  const domCitations = snapshots.flatMap((snapshot) => domCitationInventory(snapshot.root, ADAPTERS.chatgpt, snapshot))
    .map((citation, domOrder) => ({ ...citation, domOrder }));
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
      checkingReport = true;
      try {
        const main = appMain();
        const report = main && readChatGptCompletedReport(main);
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
