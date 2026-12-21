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
