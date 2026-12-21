import type { DraftOutcome, InsertionMethod } from './launch-trace';

function normalized(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n+ */g, '\n')
    .trim();
}

function currentText(element: HTMLElement): string {
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) return element.value;
  return element.innerText || element.textContent || '';
}

function verified(element: HTMLElement, text: string): boolean {
  return normalized(currentText(element)) === normalized(text);
}

export function hasOtherDraft(element: HTMLElement, text: string): boolean {
  const draft = normalized(currentText(element));
  return Boolean(draft && draft !== normalized(text));
}

export async function injectQuery(
  element: HTMLElement,
  kind: 'contenteditable' | 'textarea',
  text: string,
  record?: (method: InsertionMethod, outcome: DraftOutcome) => void,
): Promise<boolean> {
  if (!element.isConnected) {
    record?.('selection', 'unavailable');
    return false;
  }
  if (verified(element, text)) {
    record?.('existing', 'matched');
    return true;
  }
  element.focus();
  const original = currentText(element);
  const outcome = (): DraftOutcome => {
    if (!element.isConnected) return 'unavailable';
    if (verified(element, text)) return 'matched';
    return currentText(element) === original ? 'unchanged' : 'changed';
  };
  if (kind === 'textarea' && element instanceof HTMLTextAreaElement) {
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
  let pasteHandled = false;
  let pasteDispatched = false;
  try {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    pasteHandled = !element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    pasteDispatched = true;
  } catch {
    // Some browsers do not allow constructing DataTransfer or ClipboardEvent.
  }

  await Promise.resolve();
  const pasted = outcome();
  record?.('paste', !pasteDispatched ? 'unavailable' : pasteHandled && pasted === 'unchanged' ? 'handled' : pasted);
  if (pasted === 'matched') return true;
  // A handled paste may still be reconciling the editor. A second insertion can append to it.
  if (pasteHandled || pasted !== 'unchanged') return false;
  if (!selectComposer(element)) {
    record?.('selection', 'unavailable');
    return false;
  }
  document.execCommand('insertText', false, text);
  await Promise.resolve();
  const inserted = outcome();
  record?.('native', inserted);
  return inserted === 'matched';
}

function selectComposer(element: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || document.activeElement !== element) return false;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

export function submitWithEnter(element: HTMLElement): void {
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  element.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
}

export const injectionTestHooks = { normalized, currentText, verified };
