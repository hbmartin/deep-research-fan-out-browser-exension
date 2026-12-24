import type { DraftOutcome, InsertionMethod } from './launch-trace';

export const CHATGPT_RESEARCH_MENTION = '[contenteditable="false"][app-mention-name="deep-research"][app-mention-path="app://connector_openai_deep_research"]';

function normalized(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n+ */g, '\n')
    .trim();
}

export function currentText(element: HTMLElement): string {
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) return element.value;
  const text = element.innerText || element.textContent || '';
  const mention = trailingResearchMention(element);
  const label = mention?.innerText.trim();
  return label && text.trimEnd().endsWith(label) ? text.trimEnd().slice(0, -label.length) : text;
}

function trailingResearchMention(element: HTMLElement): HTMLElement | null {
  const mentions = element.querySelectorAll<HTMLElement>(CHATGPT_RESEARCH_MENTION);
  if (mentions.length !== 1) return null;
  const mention = mentions[0]!;
  const after = document.createRange();
  after.selectNodeContents(element);
  after.setStartAfter(mention);
  return after.toString().trim() ? null : mention;
}

export function draftMatches(element: HTMLElement, text: string): boolean {
  return normalized(currentText(element)) === normalized(text);
}

export function hasOtherDraft(element: HTMLElement, text: string, allowDuplicate = false): boolean {
  const draft = normalized(currentText(element));
  const desired = normalized(text);
  if (!draft || draft === desired) return false;
  return !(allowDuplicate && draft.startsWith(desired) && draft.slice(desired.length).trimStart() === desired);
}

export interface InjectionOptions {
  strategy?: 'native-first';
  /** Firefox keeps inserted line breaks in one paragraph, so each line needs its own command. */
  splitLines?: boolean;
  signal?: AbortSignal;
}

export async function injectQuery(
  element: HTMLElement,
  text: string,
  record?: (method: InsertionMethod, outcome: DraftOutcome) => void,
  { strategy, splitLines = false, signal }: InjectionOptions = {},
): Promise<boolean> {
  signal?.throwIfAborted();
  if (!element.isConnected) {
    record?.('selection', 'unavailable');
    return false;
  }
  if (draftMatches(element, text)) {
    record?.('existing', 'matched');
    return true;
  }
  element.focus();
  let original = currentText(element);
  const outcome = (): DraftOutcome => {
    if (!element.isConnected) return 'unavailable';
    if (draftMatches(element, text)) return 'matched';
    return currentText(element) === original ? 'unchanged' : 'changed';
  };
  if (element instanceof HTMLTextAreaElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    setter?.call(element, text);
    element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    const result = outcome();
    record?.('textarea', result);
    return result === 'matched';
  }

  if (!selectComposer(element)) {
    record?.('selection', 'unavailable');
    return false;
  }
  const insertNative = async () => {
    const lines = splitLines ? text.split(/\r\n?|\n/) : [text];
    lines.forEach((line, index) => {
      if (index) document.execCommand?.('insertParagraph');
      if (line || lines.length === 1) document.execCommand?.('insertText', false, line);
    });
    await Promise.resolve();
    const inserted = outcome();
    record?.('native', inserted);
    return inserted;
  };
  if (strategy === 'native-first') {
    const inserted = await insertNative();
    signal?.throwIfAborted();
    if (inserted === 'matched') return true;
    // The site's paste handler can append even when the DOM range selects the draft.
    if (inserted !== 'unchanged' || normalized(original) || !selectComposer(element)) return false;
  } else if (normalized(original)) {
    // An editor that tracks its own selection pastes at its caret, so empty it before pasting.
    document.execCommand?.('delete');
    await waitForDraft(element, () => !normalized(currentText(element)));
    signal?.throwIfAborted();
    if (!element.isConnected || normalized(currentText(element)) || !selectComposer(element)) {
      record?.('selection', element.isConnected ? 'changed' : 'unavailable');
      return false;
    }
    original = currentText(element);
  }

  const event = pasteEvent(text);
  const pasteHandled = Boolean(event && !element.dispatchEvent(event));
  await Promise.resolve();
  if (pasteHandled && outcome() === 'unchanged') await waitForDraft(element, () => outcome() !== 'unchanged');
  signal?.throwIfAborted();
  const pasted = outcome();
  record?.('paste', !event ? 'unavailable' : pasteHandled && pasted === 'unchanged' ? 'handled' : pasted);
  if (pasted === 'matched') return true;
  // A handled paste may still be reconciling the editor. A second insertion can append to it.
  if (strategy === 'native-first' || pasteHandled || pasted !== 'unchanged') return false;
  if (!selectComposer(element)) {
    record?.('selection', 'unavailable');
    return false;
  }
  return await insertNative() === 'matched';
}

/** An event without text would be handled as an empty paste, so return one only if it carries the draft. */
function pasteEvent(text: string): ClipboardEvent | undefined {
  const init = { bubbles: true, cancelable: true };
  const attempts: Array<() => ClipboardEventInit> = [
    () => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', text);
      return { ...init, clipboardData };
    },
    // Firefox ignores clipboardData and builds its own from these.
    () => ({ ...init, dataType: 'text/plain', data: text }) as ClipboardEventInit,
  ];
  for (const attempt of attempts) {
    try {
      const event = new ClipboardEvent('paste', attempt());
      if (event.clipboardData?.getData('text/plain') === text) return event;
    } catch {
      // Some browsers do not allow constructing DataTransfer or ClipboardEvent.
    }
  }
}

function waitForDraft(element: HTMLElement, settled: () => boolean): Promise<void> {
  if (settled()) return Promise.resolve();
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (settled()) finish();
    });
    const timeout = setTimeout(finish, 350);
    function finish(): void {
      observer.disconnect();
      clearTimeout(timeout);
      resolve();
    }
    observer.observe(element, { subtree: true, childList: true, characterData: true });
  });
}

function selectComposer(element: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || !element.contains(document.activeElement)) return false;
  const range = document.createRange();
  range.selectNodeContents(element);
  const mention = trailingResearchMention(element);
  if (mention) range.setEndBefore(mention);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

export function submitWithEnter(element: HTMLElement): void {
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  element.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
}

export const injectionTestHooks = { normalized, currentText, verified: draftMatches };
