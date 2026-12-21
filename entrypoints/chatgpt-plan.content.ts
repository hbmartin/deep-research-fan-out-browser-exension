import { CHATGPT_PLAN_MATCH, isChatGptPlanUrl } from '@/src/chatgpt-plan';
import type { RuntimeResponse } from '@/src/messages';
import { isVisible } from '@/src/selectors';

function startButton(): HTMLButtonElement | undefined {
  const frame = document.querySelector<HTMLIFrameElement>('iframe#root');
  const plan = frame?.contentDocument?.querySelector('main');
  if (!frame || !isVisible(frame) || !plan?.querySelector('h2') || !plan.querySelector('ul, ol')) return;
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
    if (window === window.top || !isChatGptPlanUrl(location.href)) return;
    let checking = false;
    const timer = ctx.setInterval(() => { void check(); }, 300);
    ctx.setTimeout(() => clearInterval(timer), 90_000);
    async function check() {
      if (checking || ctx.isInvalid || !startButton()) return;
      checking = true;
      try {
        const response = await browser.runtime.sendMessage({ type: 'chatgpt:check-plan-start' }) as RuntimeResponse | undefined;
        if (response?.ok && response.chatgptPlan === 'waiting') return;
        clearInterval(timer);
        if (response?.ok && response.chatgptPlan === 'start' && !ctx.isInvalid) startButton()?.click();
      } catch {
        clearInterval(timer);
      } finally {
        checking = false;
      }
    }
    void check();
  },
});
