import { normalizeUrl } from './citations';
import { renderedLines, sourceLinkInventory } from './dom-capture';
import { isEffectivelyHidden } from './selectors';
import type {
  CapturedResearchTrail,
  CapturedSearch,
  CapturedSource,
  Citation,
  DomCitation,
  ResearchSearchKind,
  ResearchSource,
  ResearchTrail,
} from './types';

const HTTP_URL = /^https?:\/\//i;
const X_STATUS_URL = /^https:\/\/(?:www\.)?x\.com\/[^/]+\/status\/\d+/i;

function cleanText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function accessibleName(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) {
    const value = labelledBy.split(/\s+/)
      .map((id) => cleanText(element.ownerDocument.getElementById(id)?.textContent))
      .filter(Boolean)
      .join(' ');
    if (value) return value;
  }
  return cleanText(element.getAttribute('aria-label') || element.getAttribute('title') || (element as HTMLElement).innerText || element.textContent);
}

function sourceFromWebAnchor(anchor: HTMLAnchorElement): CapturedSource {
  const lines = renderedLines(anchor);
  const title = lines[0] || cleanText(anchor.getAttribute('aria-label')) || anchor.hostname;
  const snippet = cleanText(lines.slice(1).join(' '));
  const outboundUrls = Array.from(anchor.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .map((item) => item.href)
    .filter((url) => HTTP_URL.test(url) && normalizeUrl(url) !== normalizeUrl(anchor.href));
  return { url: anchor.href, title, snippet: snippet || undefined, outboundUrls: [...new Set(outboundUrls)] };
}

function sourceFromXAnchor(anchor: HTMLAnchorElement): CapturedSource {
  const spans = Array.from(anchor.querySelectorAll('span')).map((span) => cleanText(span.textContent)).filter(Boolean);
  const handle = spans.find((value) => /^@[A-Za-z0-9_]+$/.test(value));
  const displayName = spans.find((value) => value !== handle && !/^\d{1,2}[hmd]$/i.test(value) && !/^[A-Z][a-z]{2}\s+\d{1,2}$/.test(value));
  const title = handle
    ? `${displayName ? `${displayName} (${handle})` : handle} on X`
    : `${displayName || 'Post'} on X`;
  const snippet = cleanText(anchor.querySelector('p')?.textContent);
  const outboundUrls = Array.from(anchor.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .map((item) => item.href)
    .filter((url) => HTTP_URL.test(url) && normalizeUrl(url) !== normalizeUrl(anchor.href));
  return { url: anchor.href, title, snippet: snippet || undefined, outboundUrls: [...new Set(outboundUrls)] };
}

function parseSearchButton(button: HTMLButtonElement): Omit<CapturedSearch, 'results'> | undefined {
  const lines = renderedLines(button);
  const kindLineIndex = lines.findIndex((line) => /^Searched\s+(?:web|𝕏|X)$/i.test(line));
  const countIndex = lines.findLastIndex((line) => /^\d+$/.test(line));
  if (kindLineIndex < 0 || countIndex <= kindLineIndex + 1) return undefined;
  const kind: ResearchSearchKind = /web/i.test(lines[kindLineIndex]!) ? 'web' : 'x';
  return {
    kind,
    query: cleanText(lines.slice(kindLineIndex + 1, countIndex).join(' ')),
    expectedResultCount: Number(lines[countIndex]),
  };
}

function webResults(panel: HTMLElement): CapturedSource[] {
  const cards = Array.from(panel.querySelectorAll<HTMLElement>('[class*="group/search-result"]'));
  if (cards.length) {
    return cards.flatMap((card) => {
      const anchor = card.querySelector<HTMLAnchorElement>('a[href^="http"]');
      return anchor ? [sourceFromWebAnchor(anchor)] : [];
    });
  }
  const anchors = Array.from(panel.querySelectorAll<HTMLAnchorElement>('a[href^="http"]'));
  const seen = new Set<string>();
  return anchors.flatMap((anchor) => {
    const url = normalizeUrl(anchor.href);
    if (seen.has(url)) return [];
    seen.add(url);
    return [sourceFromWebAnchor(anchor)];
  });
}

function xResults(panel: HTMLElement): CapturedSource[] {
  const anchors = Array.from(panel.querySelectorAll<HTMLAnchorElement>('a[href]'))
    .filter((anchor) => X_STATUS_URL.test(anchor.href))
    .filter((anchor) => !anchor.parentElement?.closest('a[href*="x.com/"][href*="/status/"]'));
  return anchors.map(sourceFromXAnchor);
}

function searchButtons(sidebar: HTMLElement): HTMLButtonElement[] {
  return Array.from(sidebar.querySelectorAll<HTMLButtonElement>('button[aria-controls]'))
    .filter((button) => renderedLines(button).some((line) => /^Searched\s+(?:web|𝕏|X)$/i.test(line)));
}

function sourceSidebars(document: Document): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('aside'))
    .filter((aside) => renderedLines(aside).some((line) => line === 'Sources'));
}

function findSourcesSidebar(document: Document): HTMLElement | undefined {
  return sourceSidebars(document).find((aside) => !isEffectivelyHidden(aside));
}

function sidebarCloseButton(sidebar: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(sidebar.querySelectorAll<HTMLButtonElement>('button'))
    .find((button) => /^close$/i.test(accessibleName(button)));
}

function sidebarBelongsToToggle(sidebar: HTMLElement, toggle: HTMLElement): boolean {
  if (toggle.getAttribute('aria-expanded') !== 'true') return false;
  const controls = toggle.getAttribute('aria-controls')?.split(/\s+/) ?? [];
  return controls.some((id) => {
    const controlled = sidebar.ownerDocument.getElementById(id);
    return controlled === sidebar || Boolean(controlled && sidebar.contains(controlled));
  });
}

function findOpenedPages(sidebar: HTMLElement): CapturedSource[] {
  const candidates = Array.from(sidebar.querySelectorAll<HTMLElement>('div'))
    .filter((element) => renderedLines(element)[0] === 'Opened page')
    .filter((element) => element.querySelector<HTMLAnchorElement>('a[href^="http"]'));
  const smallest = candidates.filter((element) => !candidates.some((other) => other !== element && element.contains(other)));
  const seen = new Set<string>();
  return smallest.flatMap((element) => {
    const anchor = element.querySelector<HTMLAnchorElement>('a[href^="http"]');
    if (!anchor) return [];
    const url = normalizeUrl(anchor.href);
    if (seen.has(url)) return [];
    seen.add(url);
    const lines = renderedLines(element);
    return [{ url: anchor.href, title: cleanText(lines.slice(1).join(' ')) || anchor.hostname }];
  });
}

function reportedCount(toggle: HTMLElement): number | undefined {
  const match = accessibleName(toggle).match(/(\d+)\s+sources?\b/i);
  return match ? Number(match[1]) : undefined;
}

async function waitFor<T>(read: () => T | undefined, deadline: number, signal?: AbortSignal): Promise<T | undefined> {
  signal?.throwIfAborted();
  let value = read();
  while (value === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    signal?.throwIfAborted();
    value = read();
  }
  return value;
}

function openPanels(document: Document): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('aside, [role="dialog"]')).filter((panel) => !isEffectivelyHidden(panel));
}

/** Closes what the Sources control opened, even when it is not a list this code can read. */
function closeOpenedPanels(toggle: HTMLElement, before: readonly HTMLElement[]): void {
  if (toggle.isConnected && toggle.getAttribute('aria-expanded') === 'true') {
    toggle.click();
    return;
  }
  for (const panel of openPanels(toggle.ownerDocument).filter((item) => !before.includes(item))) {
    const close = sidebarCloseButton(panel);
    if (close) close.click();
    else panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
  }
}

export interface GrokResponseSources {
  sources: DomCitation[];
  warnings: string[];
}

/** Reads the source list that some Grok answers open in a dialog. Resolves to nothing if no links appear there. */
export async function captureGrokResponseSources(toggle: HTMLElement | null, signal?: AbortSignal): Promise<GrokResponseSources | undefined> {
  if (!toggle?.matches('[data-testid="conversation-response-sources"][aria-haspopup="dialog"]')) return;
  signal?.throwIfAborted();
  const expected = reportedCount(toggle);
  const wasOpen = toggle.getAttribute('aria-expanded') === 'true';
  const before = openPanels(toggle.ownerDocument);
  if (!wasOpen) toggle.click();
  const read = () => {
    const id = toggle.getAttribute('aria-controls');
    const panel = id ? toggle.ownerDocument.getElementById(id) : null;
    return panel?.matches('[role="dialog"]') && !isEffectivelyHidden(panel) ? sourceLinkInventory(panel) : [];
  };
  const count = (sources: DomCitation[]) => new Set(sources.map((source) => normalizeUrl(source.url))).size;
  try {
    let previous = 0;
    // The list can fill in gradually, so wait for the count on the control, or for the list to stop growing.
    await waitFor(() => {
      const found = count(read());
      const complete = found > 0 && (expected === undefined ? found === previous : found >= expected);
      previous = found;
      return complete || undefined;
    }, Date.now() + 3200, signal);
    const sources = read();
    const found = count(sources);
    if (!found) return;
    return { sources, warnings: expected !== undefined && found < expected
      ? [`Grok reported ${expected} sources but ${found} were captured.`] : [] };
  } finally {
    if (!wasOpen) closeOpenedPanels(toggle, before);
  }
}

/** Lists what a research trail found as sources without a position in the report. */
export function trailCitations({ searches, openedPages }: CapturedResearchTrail): DomCitation[] {
  return [...searches.flatMap((search) => search.results), ...openedPages].map(({ url, title }, domOrder) => ({
    url, title, domOrder, sourceList: true as const, contextBefore: '', contextAfter: '',
  }));
}

export async function captureGrokResearchTrail(
  document: Document,
  toggle?: HTMLElement | null,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<CapturedResearchTrail> {
  signal?.throwIfAborted();
  const warnings: string[] = [];
  const total = toggle ? reportedCount(toggle) : undefined;
  let sidebar = findSourcesSidebar(document);
  if (!toggle) {
    return { reportedResultCount: total, searches: [], openedPages: [], warnings: ['Grok Sources control was not found.'] };
  }
  // An open sidebar may belong to an older answer. Close it before activating
  // the requested answer unless its expanded control explicitly owns the panel.
  if (sidebar && !sidebarBelongsToToggle(sidebar, toggle)) {
    const close = sidebarCloseButton(sidebar);
    close?.click();
    const closed = close && await waitFor(
      () => findSourcesSidebar(document) === undefined ? true : undefined,
      Date.now() + Math.min(timeoutMs, 3000), signal,
    );
    if (!closed) {
      return { reportedResultCount: total, searches: [], openedPages: [], warnings: ['Could not verify which answer owns the open Grok Sources sidebar.'] };
    }
    sidebar = undefined;
  }
  const openedByCapture = !sidebar;
  const before = openPanels(document);
  if (!sidebar) {
    toggle.click();
    sidebar = await waitFor(() => {
      const visible = sourceSidebars(document).filter((panel) => !isEffectivelyHidden(panel));
      const owned = visible.filter((panel) => sidebarBelongsToToggle(panel, toggle));
      if (owned.length === 1) return owned[0];
      return visible.length === 1 ? visible[0] : undefined;
    }, Date.now() + Math.min(timeoutMs, 3000), signal);
  }
  if (!sidebar) {
    closeOpenedPanels(toggle, before);
    warnings.push('Grok Sources sidebar did not open.');
    return { reportedResultCount: total, searches: [], openedPages: [], warnings };
  }

  try {
    const buttons = searchButtons(sidebar);
    if (!buttons.length) warnings.push('No Grok search groups were found in the Sources sidebar.');
    const searches: CapturedSearch[] = [];
    const groupWaitMs = Math.max(50, Math.floor(timeoutMs / Math.max(1, buttons.length)));
    for (const button of buttons) {
      signal?.throwIfAborted();
      const parsed = parseSearchButton(button);
      if (!parsed) {
        warnings.push('A Grok search group heading could not be parsed.');
        continue;
      }
      if (button.getAttribute('aria-expanded') !== 'true') button.click();
      const groupDeadline = Date.now() + groupWaitMs;
      const panelId = button.getAttribute('aria-controls');
      const panel = panelId
        ? await waitFor(() => document.getElementById(panelId) as HTMLElement | null || undefined, groupDeadline, signal)
        : undefined;
      if (!panel) {
        warnings.push(`The ${parsed.kind} search “${parsed.query}” did not expose a results panel.`);
        searches.push({ ...parsed, results: [] });
        continue;
      }
      const readResults = () => parsed.kind === 'web' ? webResults(panel) : xResults(panel);
      let results = readResults();
      while (results.length < parsed.expectedResultCount && Date.now() < groupDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        signal?.throwIfAborted();
        results = readResults();
      }
      if (results.length !== parsed.expectedResultCount) {
        warnings.push(`The ${parsed.kind} search “${parsed.query}” reported ${parsed.expectedResultCount} results but ${results.length} were captured.`);
      }
      searches.push({ ...parsed, results });
    }

    const openedPages = findOpenedPages(sidebar);
    const capturedCount = searches.reduce((sum, search) => sum + search.results.length, 0);
    if (total !== undefined && capturedCount !== total) {
      warnings.push(`Grok reported ${total} sources but ${capturedCount} search results were captured.`);
    }

    return { reportedResultCount: total, searches, openedPages, warnings: [...new Set(warnings)] };
  } finally {
    if (openedByCapture && sidebar.isConnected) sidebarCloseButton(sidebar)?.click();
  }
}

export function normalizeResearchTrail(captured: CapturedResearchTrail, citations: Citation[]): ResearchTrail {
  const sources: ResearchSource[] = [];
  const byUrl = new Map<string, ResearchSource>();
  const citedUrls = new Set(citations.map((citation) => normalizeUrl(citation.url)));
  const warnings = [...captured.warnings];

  const merge = (candidate: CapturedSource, searchIndex?: number, opened = false): ResearchSource | undefined => {
    if (!HTTP_URL.test(candidate.url)) return undefined;
    const url = normalizeUrl(candidate.url);
    let source = byUrl.get(url);
    if (!source) {
      source = {
        id: `SRC-${String(sources.length + 1).padStart(3, '0')}`,
        url,
        title: cleanText(candidate.title) || url,
        snippet: cleanText(candidate.snippet) || undefined,
        outboundUrls: [],
        searchIndexes: [],
        opened: false,
        cited: citedUrls.has(url),
      };
      sources.push(source);
      byUrl.set(url, source);
    } else if (cleanText(candidate.snippet).length > cleanText(source.snippet).length) {
      source.snippet = cleanText(candidate.snippet);
    }
    if (searchIndex !== undefined && !source.searchIndexes.includes(searchIndex)) source.searchIndexes.push(searchIndex);
    source.opened ||= opened;
    for (const outbound of candidate.outboundUrls ?? []) {
      if (!HTTP_URL.test(outbound)) continue;
      const normalized = normalizeUrl(outbound);
      if (normalized !== url && !source.outboundUrls.includes(normalized)) source.outboundUrls.push(normalized);
    }
    return source;
  };

  const searches = captured.searches.map((search, offset) => {
    const index = offset + 1;
    const sourceIds = search.results.flatMap((candidate) => {
      const source = merge(candidate, index);
      return source ? [source.id] : [];
    });
    const mismatchAlreadyReported = warnings.some((warning) => warning.includes(`search “${search.query}” reported`));
    if (sourceIds.length !== search.expectedResultCount && !mismatchAlreadyReported) {
      warnings.push(`Search ${index} expected ${search.expectedResultCount} results but captured ${sourceIds.length}.`);
    }
    return {
      index,
      kind: search.kind,
      query: search.query,
      expectedResultCount: search.expectedResultCount,
      capturedResultCount: sourceIds.length,
      sourceIds,
    };
  });
  for (const opened of captured.openedPages) merge(opened, undefined, true);

  const capturedResultCount = searches.reduce((sum, search) => sum + search.capturedResultCount, 0);
  const expectedResultCount = captured.reportedResultCount
    ?? searches.reduce((sum, search) => sum + search.expectedResultCount, 0);
  const totalMismatchAlreadyReported = warnings.some((warning) => warning.includes(`Grok reported ${expectedResultCount} sources`));
  if (capturedResultCount !== expectedResultCount && !totalMismatchAlreadyReported) {
    warnings.push(`Expected ${expectedResultCount} total search results but captured ${capturedResultCount}.`);
  }
  const uniqueWarnings = [...new Set(warnings)];
  return {
    searches,
    sources,
    expectedResultCount,
    capturedResultCount,
    complete: uniqueWarnings.length === 0 && capturedResultCount === expectedResultCount,
    warnings: uniqueWarnings,
  };
}
