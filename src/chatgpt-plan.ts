export const CHATGPT_PLAN_ORIGIN = 'https://connector-id-dfbccc248e43b6fe7d187129e21b5ec8.web-sandbox.oaiusercontent.com';
export const CHATGPT_PLAN_MATCH = `${CHATGPT_PLAN_ORIGIN}/*`;

export function isChatGptPlanUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.origin === CHATGPT_PLAN_ORIGIN && url.pathname === '/' && url.searchParams.get('app') === 'skybridge';
  } catch {
    return false;
  }
}

const IDENTIFY = 'deep-research-fan-out:identify-card';
const IDENTIFIED = 'deep-research-fan-out:card-identified';
const cardTokens = new WeakMap<HTMLIFrameElement, string>();

/**
 * Gives a research card a token that only the extension script inside it can know, because several cards
 * share one address. Resolves to nothing when no script answers.
 */
export function identifyChatGptCard(card: HTMLIFrameElement, timeoutMs = 500): Promise<string | undefined> {
  const target = card.contentWindow;
  if (!target) return Promise.resolve(undefined);
  const token = cardTokens.get(card) ?? crypto.randomUUID();
  cardTokens.set(card, token);
  return new Promise((resolve) => {
    const finish = (value?: string) => {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      resolve(value);
    };
    const onMessage = ({ source, origin, data }: MessageEvent) => {
      if (source === target && origin === CHATGPT_PLAN_ORIGIN && data?.type === IDENTIFIED && data.token === token) finish(token);
    };
    const timer = setTimeout(finish, timeoutMs);
    window.addEventListener('message', onMessage);
    target.postMessage({ type: IDENTIFY, token }, CHATGPT_PLAN_ORIGIN);
  });
}

/** Runs inside a card. Returns the token from the page that embeds it, and confirms it to that page. */
export function acceptChatGptCardToken({ source, origin, data }: MessageEvent, pageOrigin: string): string | undefined {
  if (source !== window.parent || origin !== pageOrigin || data?.type !== IDENTIFY || typeof data.token !== 'string') return;
  window.parent.postMessage({ type: IDENTIFIED, token: data.token }, pageOrigin);
  return data.token;
}
