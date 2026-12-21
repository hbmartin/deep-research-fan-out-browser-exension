// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { normalizeUrl, reconcileCitations, tokenContainment, tokenSimilarity } from '../src/citations';
import type { DomCitation } from '../src/types';

const citation = (url: string, markerText?: string, contextBefore = ''): DomCitation => ({
  url, markerText, contextBefore, contextAfter: '', domOrder: 0,
});

describe('URL normalization', () => {
  it('strips fixed tracking parameters and normalizes hosts and slashes', () => {
    expect(normalizeUrl('https://EXAMPLE.com/path/?utm_source=x&gclid=y&q=1#part')).toBe('https://example.com/path?q=1');
  });
});

describe('citation reconciliation', () => {
  it('recognizes a short DOM excerpt contained in a longer copied report', () => {
    expect(tokenContainment('Intro. A focused excerpt about lunar geology with more analysis afterward.', 'A focused excerpt about lunar geology')).toBe(1);
  });

  it('reconciles every distinct provider fixture scenario', () => {
    const fixtures = JSON.parse(readFileSync(new URL('./fixtures/provider-reports.json', import.meta.url), 'utf8')) as Array<{
      provider: string;
      case: string;
      style: 'numeric_bracket' | 'superscript' | 'markdown_link' | 'none';
      body: string;
      citations: DomCitation[];
      expectedMarkdown: string;
      expectedCitationCount: number;
    }>;
    expect(new Set(fixtures.map((fixture) => fixture.provider))).toEqual(new Set(['chatgpt', 'claude', 'gemini', 'grok']));
    expect(new Set(fixtures.map((fixture) => fixture.style))).toEqual(new Set(['markdown_link', 'numeric_bracket', 'superscript', 'none']));
    for (const fixture of fixtures) {
      const result = reconcileCitations(fixture.body, fixture.citations, fixture.style);
      expect(result.markdown, `${fixture.provider}: ${fixture.case}`).toBe(fixture.expectedMarkdown);
      expect(result.citations, `${fixture.provider}: ${fixture.case}`).toHaveLength(fixture.expectedCitationCount);
      expect(result.citations.filter((item) => item.placement === 'inline'), `${fixture.provider}: ${fixture.case}`).toHaveLength(fixture.expectedCitationCount);
      expect(result.unplacedCitationCount, `${fixture.provider}: ${fixture.case}`).toBe(0);
    }
  });

  it('normalizes surviving Markdown links', () => {
    const result = reconcileCitations(
      'A claim [Source](https://example.com/a?utm_source=x).',
      [citation('https://example.com/a')],
      'markdown_link',
    );
    expect(result.markdown).toContain('[1](https://example.com/a)');
    expect(result.citations[0]).toMatchObject({ index: 1, placement: 'inline' });
  });

  it('maps numeric markers only when counts match', () => {
    const result = reconcileCitations('First claim [7]. Second claim [8].', [citation('https://a.test'), citation('https://b.test')], 'numeric_bracket');
    expect(result.markdown).toContain('[1](https://a.test/)');
    expect(result.markdown).toContain('[2](https://b.test/)');
    expect(result.unplacedCitationCount).toBe(0);
  });

  it('places unambiguous stripped citations and leaves weak matches unplaced', () => {
    const body = 'The reviewed evidence indicates a durable response. A separate observation follows.';
    const result = reconcileCitations(body, [
      citation('https://a.test', undefined, 'The reviewed evidence indicates a durable response.'),
      { ...citation('https://b.test', undefined, 'words absent from the report entirely'), domOrder: 1 },
    ], 'none');
    expect(result.citations.some((item) => item.placement === 'inline')).toBe(true);
    expect(result.unplacedCitationCount).toBe(1);
  });

  it('places later citations after Markdown has shifted raw and plain coordinates', () => {
    const body = [
      'A [descriptive label](https://example.com/a/very/long/source/path) introduces the report.',
      'The first independently verified finding is complete.',
      'The second independently verified finding is also complete.',
    ].join(' ');
    const result = reconcileCitations(body, [
      citation('https://first.test', undefined, 'The first independently verified finding is complete.'),
      { ...citation('https://second.test', undefined, 'The second independently verified finding is also complete.'), domOrder: 1 },
    ], 'none');
    expect(result.unplacedCitationCount).toBe(0);
    expect(result.markdown).toContain('[1](https://first.test/)');
    expect(result.markdown).toContain('[2](https://second.test/)');
  });

  it('moves fallback insertions outside Markdown link syntax', () => {
    const result = reconcileCitations(
      'A [durable response](https://existing.test) continues without terminal punctuation',
      [citation('https://citation.test', undefined, 'durable response')],
      'none',
    );
    expect(result.markdown).toContain('[durable response](https://existing.test)[1](https://citation.test/)');
    expect(result.markdown).not.toContain('[durable response[1]');
  });

  it('does not invent a fuzzy offset when the anchor token is absent', () => {
    const body = `${'prefix '.repeat(8)}alpha beta gamma delta epsilon zeta eta theta iota kappa lambda`;
    const result = reconcileCitations(body, [
      citation('https://fuzzy.test', undefined, 'missing alpha beta gamma delta epsilon zeta eta theta iota kappa lambda'),
    ], 'none');
    expect(result.unplacedCitationCount).toBe(1);
    expect(result.markdown).not.toContain('https://fuzzy.test');
  });

  it('replaces every superscript marker when inventory URLs repeat', () => {
    const result = reconcileCitations('One¹ two² three³ four⁴.', [
      citation('https://a.test', '¹'),
      { ...citation('https://a.test', '²'), domOrder: 1 },
      { ...citation('https://b.test', '³'), domOrder: 2 },
      { ...citation('https://a.test', '⁴'), domOrder: 3 },
    ], 'superscript');
    expect(result.markdown).not.toMatch(/[¹²³⁴]/);
    expect(result.markdown.match(/https:\/\/a\.test\//g)).toHaveLength(3);
    expect(result.markdown.match(/https:\/\/b\.test\//g)).toHaveLength(1);
  });

  it.each([
    ['escaped parentheses', 'https://www.thelancet.com/article/S0140-6736(20)30183-5', 'https://www.thelancet.com/article/S0140-6736\\(20\\)30183-5'],
    ['balanced parentheses', 'https://en.wikipedia.org/wiki/Trial_(law)', 'https://en.wikipedia.org/wiki/Trial_(law)'],
    ['an escaped pipe', 'https://example.com/a|b', 'https://example.com/a\\|b'],
    ['a link title', 'https://example.com/titled', 'https://example.com/titled "A (short) title"'],
  ])('renumbers a citation whose link has %s', (_, url, written) => {
    const markdown = `Listed last [7](https://first.test/). Claim [3](${written}) stands.`;
    const result = reconcileCitations(markdown, [
      { ...citation(url), domOrder: 0 }, { ...citation('https://first.test/'), domOrder: 1 },
    ], 'markdown_link');
    expect(result.unplacedCitationCount).toBe(0);
    expect(result.markdown).toMatch(/Listed last \[2\]\(https:\/\/first\.test\/\)\. Claim \[1\]\(.+\) stands\.$/);
    expect(result.citations.map((entry) => entry.url)).toEqual([url, 'https://first.test/']);
  });

  it('keeps an inserted citation outside a link whose URL contains parentheses', () => {
    const markdown = 'Evidence before [study](https://a.test/x\\(1\\)y) and after.';
    const result = reconcileCitations(markdown, [citation('https://b.test/', undefined, 'Evidence before study')], 'markdown_link');
    expect(result.markdown).toContain('[study](https://a.test/x\\(1\\)y)');
    expect(result.markdown).toContain('[1](https://b.test/)');
  });

  it('lists panel-only sources without counting them as unplaced citations', () => {
    const result = reconcileCitations('Report body.', [
      { ...citation('https://panel.test/'), sourceList: true },
      { ...citation('https://body.test/'), domOrder: 1 },
      { ...citation('https://both.test/'), domOrder: 2, sourceList: true },
      { ...citation('https://both.test/'), domOrder: 3 },
    ], 'markdown_link');
    expect(result.unplacedCitationCount).toBe(2);
    expect(result.citations.map((entry) => [entry.url, entry.placement])).toEqual([
      ['https://body.test/', 'unplaced'], ['https://both.test/', 'unplaced'], ['https://panel.test/', 'listed'],
    ]);
  });

  it('uses a conservative token similarity score', () => {
    expect(tokenSimilarity('alpha beta gamma', 'alpha beta gamma')).toBe(1);
    expect(tokenSimilarity('alpha beta', 'unrelated terms')).toBe(0);
  });
});
