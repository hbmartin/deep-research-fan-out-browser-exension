import TurndownService from 'turndown';
import type { ProviderAdapter } from './adapters';
import { normalizeUrl } from './citations';
import { cloneVisibleContent, findAll, isEffectivelyHidden } from './selectors';
import { DURATION_PATTERN } from './durations';
import type { DomCitation } from './types';

const DOM_ONLY_COMPLETION_MIN_CHARS = 1000;
const DOM_ONLY_COMPLETION_MIN_MS = 30_000;
const RESPONSE_CONTENT_EXCLUSIONS = 'button, script, style, svg, form, input, textarea';
const ACTIVITY_CITATION_CONTENT = 'a[href], sup, [data-testid*="citation" i], [data-test-id*="citation" i], [aria-label*="citation" i]';

export function normalizeVisibleText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function citationAnchors(root: HTMLElement, adapter: ProviderAdapter): HTMLAnchorElement[] {
  return findAll(adapter.selectors.citationAnchors, root, { extractionRoot: root })
    .filter((element): element is HTMLAnchorElement => element.tagName === 'A');
}

export function domCitationCount(root: HTMLElement, adapter: ProviderAdapter): number {
  return citationAnchors(root, adapter).filter((anchor) => anchor.href.startsWith('http')).length;
}

export function domCitationInventory(root: HTMLElement, adapter: ProviderAdapter, snapshot?: ResponseSnapshot): DomCitation[] {
  const anchors = citationAnchors(root, adapter);
  const fullText = (snapshot?.root === root ? snapshot : createResponseSnapshot(root)).text;
  let cursor = 0;
  return anchors.flatMap((anchor, domOrder) => {
    const url = anchor.href;
    if (!url.startsWith('http')) return [];
    const markerText = normalizeVisibleText(anchor.innerText || anchor.textContent || '');
    let position = markerText ? fullText.indexOf(markerText, cursor) : cursor;
    if (position < 0) position = cursor;
    cursor = position + markerText.length;
    return [{
      url,
      title: anchor.getAttribute('aria-label') || anchor.getAttribute('title') || markerText || undefined,
      markerText: markerText || undefined,
      domOrder,
      contextBefore: fullText.slice(Math.max(0, position - 120), position),
      contextAfter: fullText.slice(cursor, cursor + 60),
    }];
  });
}

/** Text beside inline elements belongs to one line, as in `<b>Protected</b> routes`. */
function hasRunningText(element: Element): boolean {
  return !element.querySelector('div, p')
    && Array.from(element.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
}

export function renderedLines(element: Element): string[] {
  const rendered = element instanceof HTMLElement ? element.innerText : element.textContent;
  const lines = (rendered ?? '').split(/\n+/).map(normalizeVisibleText).filter(Boolean);
  if (hasRunningText(element)) return lines;
  let whole: Element | undefined;
  const leaves = Array.from(element.querySelectorAll<HTMLElement>('div, span, p, a'))
    .filter((item) => {
      if (whole?.contains(item) || (item.children.length && !hasRunningText(item))) return false;
      whole = item;
      return true;
    })
    .map((item) => normalizeVisibleText(item.textContent ?? ''))
    .filter(Boolean);
  const distinctLeaves = leaves.filter((line, index) => line !== leaves[index - 1]);
  return distinctLeaves.length > lines.length ? distinctLeaves : lines;
}

/** Cards put the title, site and snippet in one link. Only the title belongs in a reference. */
export function sourceLinkTitle(anchor: HTMLAnchorElement): string | undefined {
  const site = (value: string) => value.toLowerCase().replace(/^www\./, '');
  const label = normalizeVisibleText(anchor.querySelector('[data-test-id="title"], [data-testid="title"]')?.textContent
    || anchor.getAttribute('aria-label') || '');
  if (label) return label;
  const lines = renderedLines(anchor);
  return lines.find((line) => site(line) !== site(anchor.hostname)) ?? lines[0];
}

export function sourceLinkInventory(root: HTMLElement, selector = 'a[href^="http"]'): DomCitation[] {
  return Array.from(root.querySelectorAll<HTMLAnchorElement>(selector)).filter((anchor) => (
    /^https?:\/\//i.test(anchor.href) && !isEffectivelyHidden(anchor, { extractionRoot: root })
  )).map((anchor, domOrder) => ({
    url: anchor.href,
    title: sourceLinkTitle(anchor),
    domOrder,
    sourceList: true as const,
    contextBefore: '',
    contextAfter: '',
  }));
}

export function mergeCitationInventories(before: DomCitation[], after: DomCitation[]): DomCitation[] {
  if (!after.length) return before.map((citation, domOrder) => ({ ...citation, domOrder }));
  const occurrenceKey = (citation: DomCitation) => normalizeUrl(citation.url);
  const remainingAfter = new Map<string, number>();
  for (const citation of after) {
    const key = occurrenceKey(citation);
    remainingAfter.set(key, (remainingAfter.get(key) ?? 0) + 1);
  }
  const beforeOnly = before.filter((citation) => {
    const key = occurrenceKey(citation);
    const remaining = remainingAfter.get(key) ?? 0;
    if (!remaining) return true;
    remainingAfter.set(key, remaining - 1);
    return false;
  });
  return [...after, ...beforeOnly].map((citation, domOrder) => ({ ...citation, domOrder }));
}

export type ToggleState = 'expanded' | 'collapsed' | 'unknown';

export function sourceToggleState(toggle: HTMLElement): ToggleState {
  const expanded = toggle.getAttribute('aria-expanded')?.toLowerCase();
  if (expanded === 'true') return 'expanded';
  if (expanded === 'false') return 'collapsed';
  const state = toggle.getAttribute('data-state')?.toLowerCase();
  if (state === 'open' || state === 'expanded') return 'expanded';
  if (state === 'closed' || state === 'collapsed') return 'collapsed';
  return 'unknown';
}

export function shouldOpenSourceToggle(toggle: HTMLElement): boolean {
  return sourceToggleState(toggle) !== 'expanded';
}

export function cloneResponseContent(root: HTMLElement): HTMLElement {
  return cloneVisibleContent(root, RESPONSE_CONTENT_EXCLUSIONS);
}

export interface ResponseSnapshot {
  root: HTMLElement;
  content: HTMLElement;
  text: string;
  activityText: string;
  activityTextWithoutCitations: string;
}

const DURATION = DURATION_PATTERN;
const BARE_DURATION = new RegExp(`^${DURATION}$`, 'i');
const EXPLICIT_ELAPSED_DURATION = new RegExp(`^(?:elapsed(?: time)?[:\\s]+${DURATION}|${DURATION}\\s+elapsed)$`, 'i');
const REPORT_BEARING_ELEMENT = 'p, li, h1, h2, h3, h4, h5, h6, table, thead, tbody, tfoot, tr, th, td';

function isElapsedTimerElement(element: Element, preserveReportBearing = true): boolean {
  if (preserveReportBearing
    && (element.closest(REPORT_BEARING_ELEMENT)
      || element.querySelector(REPORT_BEARING_ELEMENT))) return false;
  const text = normalizeVisibleText(element.textContent ?? '');
  if (EXPLICIT_ELAPSED_DURATION.test(text)) return true;
  if (!BARE_DURATION.test(text)) return false;
  return [element.getAttribute('aria-label'), element.getAttribute('title'), element.getAttribute('data-testid')]
    .some((value) => value !== null && /\belapsed(?:[\s_-]+(?:time|timer))?\b/i.test(value));
}

const INLINE_ELAPSED_DURATION = new RegExp(
  String.raw`(?:\s*[·•—-]\s*)?(?:elapsed(?: time)?[:\s]+${DURATION}|${DURATION}\s+elapsed)|\s*[·•—-]\s*${DURATION}\s*$`,
  'gi',
);

export function normalizeActivityText(value: string): string {
  INLINE_ELAPSED_DURATION.lastIndex = 0;
  return normalizeVisibleText(value.replace(INLINE_ELAPSED_DURATION, ' '));
}

const TEXT_BOUNDARY_ELEMENTS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION',
  'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);

function structurallySeparatedText(root: HTMLElement): string {
  let output = '';
  const boundary = () => {
    if (output && !/\s$/.test(output)) output += ' ';
  };
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      output += node.textContent ?? '';
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const separatesText = TEXT_BOUNDARY_ELEMENTS.has((node as Element).tagName);
    if (separatesText) boundary();
    for (const child of Array.from(node.childNodes)) visit(child);
    if (separatesText) boundary();
  };
  visit(root);
  return normalizeVisibleText(output);
}

export function visibleMessageText(root: HTMLElement, excludedSelector: string): string {
  return structurallySeparatedText(cloneVisibleContent(root, `${RESPONSE_CONTENT_EXCLUSIONS}, ${excludedSelector}`));
}

export function createResponseSnapshot(root: HTMLElement): ResponseSnapshot {
  const content = cloneResponseContent(root);
  for (const element of Array.from(content.querySelectorAll('*'))) {
    if (isElapsedTimerElement(element)) element.remove();
  }
  const activityContent = content.cloneNode(true) as HTMLElement;
  for (const element of Array.from(activityContent.querySelectorAll('*'))) {
    if (isElapsedTimerElement(element, false)) element.remove();
  }
  const activityText = normalizeActivityText(structurallySeparatedText(activityContent));
  let activityTextWithoutCitations: string | undefined;
  const snapshot = {
    root,
    content,
    text: structurallySeparatedText(content),
    activityText,
  } as ResponseSnapshot;
  Object.defineProperty(snapshot, 'activityTextWithoutCitations', {
    enumerable: true,
    get() {
      if (activityTextWithoutCitations === undefined) {
        activityContent.querySelectorAll(ACTIVITY_CITATION_CONTENT).forEach((element) => element.remove());
        activityTextWithoutCitations = normalizeActivityText(structurallySeparatedText(activityContent));
      }
      return activityTextWithoutCitations;
    },
  });
  return snapshot;
}

/** Markdown has no merged cells. Keep each value in its own column and leave the cells it spans empty. */
function tableGrid(table: HTMLTableElement, render: (cell: HTMLElement) => string): string[][] {
  const span = (cell: HTMLElement, name: 'rowspan' | 'colspan') => Number.parseInt(cell.getAttribute(name) ?? '1', 10);
  const rows = Array.from(table.rows);
  const grid: string[][] = rows.map(() => []);
  rows.forEach((row, rowIndex) => {
    const sectionEnd = rows.findLastIndex((other) => other.parentElement === row.parentElement);
    let column = 0;
    for (const cell of Array.from(row.cells)) {
      while (grid[rowIndex]![column] !== undefined) column += 1;
      const columns = Math.min(1000, Math.max(1, span(cell, 'colspan') || 1));
      const height = span(cell, 'rowspan');
      // A rowspan of zero reaches the end of its table section.
      const lastRow = height === 0 ? sectionEnd : Math.min(sectionEnd, rowIndex + Math.max(1, height || 1) - 1);
      for (let y = rowIndex; y <= lastRow; y += 1) {
        for (let x = column; x < column + columns; x += 1) grid[y]![x] ??= '';
      }
      grid[rowIndex]![column] = render(cell);
      column += columns;
    }
  });
  return grid;
}

export function contentToMarkdown(content: HTMLElement): string {
  const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
  turndown.addRule('markdownTable', {
    filter: 'table',
    replacement: (_, node) => {
      const table = node as HTMLTableElement;
      const inline = (element: HTMLElement) => turndown.turndown(element.innerHTML).replace(/\s*\n\s*/g, ' ');
      const caption = Array.from(table.children).find((child) => child.tagName === 'CAPTION') as HTMLElement | undefined;
      const title = caption ? `\n\n${inline(caption)}` : '';
      const rows = tableGrid(table, (cell) => inline(cell).replace(/\|/g, '\\|'));
      const columns = Math.max(0, ...rows.map((row) => row.length));
      if (!columns) return title;
      rows.splice(1, 0, Array.from({ length: columns }, () => '---'));
      return `${title}\n\n${rows.map((row) => `| ${Array.from({ length: columns }, (_, index) => row[index] ?? '').join(' | ')} |`).join('\n')}\n\n`;
    },
  });
  turndown.addRule('removeUnsafe', { filter: ['form', 'input', 'textarea'], replacement: () => '' });
  return turndown.turndown(content).trim();
}

function isTextMatch(text: string, pattern?: RegExp, maximumLength?: number): boolean {
  if (!pattern || !text || (maximumLength !== undefined && text.length > maximumLength)) return false;
  pattern.lastIndex = 0;
  return pattern.test(text);
}

function isResponseMatch(root: HTMLElement | null, pattern?: RegExp, maximumLength?: number, snapshot?: ResponseSnapshot): boolean {
  if (!root || !pattern) return false;
  const text = snapshot?.root === root ? snapshot.text : createResponseSnapshot(root).text;
  return isTextMatch(text, pattern, maximumLength);
}

export function isClarifyingResponse(root: HTMLElement | null, pattern?: RegExp, snapshot?: ResponseSnapshot): boolean {
  return isResponseMatch(root, pattern, 5000, snapshot);
}

export function isProgressResponse(root: HTMLElement | null, pattern?: RegExp, copyAvailable = false, snapshot?: ResponseSnapshot): boolean {
  if (!root) return false;
  const response = snapshot?.root === root ? snapshot : createResponseSnapshot(root);
  const { content, activityText } = response;
  const hasReportBody = Array.from(content.querySelectorAll('p, li, table'))
    .some((element) => normalizeVisibleText(element.textContent ?? '').length >= 80);
  if (copyAvailable && content.querySelector('h1, h2, h3') && hasReportBody) return false;
  if (isTextMatch(activityText, pattern, 1000)) return true;
  if (activityText.length >= 40) return false;
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button'))
    .filter((button) => !isEffectivelyHidden(button, { extractionRoot: root }))
    .some((button) => isTextMatch(normalizeVisibleText(button.innerText || button.textContent || ''), pattern, 1000));
}

export function isQuotaResponse(root: HTMLElement | null, pattern?: RegExp, snapshot?: ResponseSnapshot): boolean {
  return isResponseMatch(root, pattern, 2000, snapshot);
}

export interface FinalResponseBaseline {
  roots: ReadonlySet<HTMLElement>;
  signatures: ReadonlySet<string>;
}

function finalResponseSignature(root: HTMLElement, snapshot?: ResponseSnapshot): string {
  const stableId = root.getAttribute('data-message-id') || root.id;
  if (stableId) return `id:${stableId}`;
  const text = snapshot?.root === root ? snapshot.activityText : createResponseSnapshot(root).activityText;
  return `text:${text}`;
}

export function responseFingerprint(root: HTMLElement, text: string): string {
  const stableId = root.getAttribute('data-message-id') || root.id;
  return `${stableId ? `id:${stableId}` : 'anonymous'}\u0000${text}`;
}

export interface StableResponseCandidate {
  fingerprint: string;
  since: number;
}

export function evaluateStableResponse(
  root: HTMLElement | null,
  copyAvailable: boolean,
  candidate: StableResponseCandidate | undefined,
  now: number,
  debounceMs: number,
  snapshot?: ResponseSnapshot,
): { candidate?: StableResponseCandidate; ready: boolean } {
  if (!root) return { ready: false };
  const text = (snapshot?.root === root ? snapshot : createResponseSnapshot(root)).activityText;
  if (text.length < (copyAvailable ? 1 : DOM_ONLY_COMPLETION_MIN_CHARS)) return { ready: false };
  const fingerprint = responseFingerprint(root, text);
  if (candidate?.fingerprint !== fingerprint) {
    return { candidate: { fingerprint, since: now }, ready: false };
  }
  const requiredStabilityMs = copyAvailable ? debounceMs : Math.max(DOM_ONLY_COMPLETION_MIN_MS, debounceMs * 3);
  return { candidate, ready: now - candidate.since >= requiredStabilityMs };
}

export function createFinalResponseBaseline(roots: readonly HTMLElement[]): FinalResponseBaseline {
  return {
    roots: new Set(roots),
    signatures: new Set(roots.map((root) => finalResponseSignature(root))),
  };
}

export function isNewFinalResponse(
  root: HTMLElement | null,
  baseline: FinalResponseBaseline,
  snapshot?: ResponseSnapshot,
): root is HTMLElement {
  return Boolean(root && !baseline.roots.has(root) && !baseline.signatures.has(finalResponseSignature(root, snapshot)));
}
