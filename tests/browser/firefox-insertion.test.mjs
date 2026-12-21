import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { firefox } from 'playwright';
import { build } from 'vite';

const query = 'Compare bicycle commuting times.\n\nUse two public data sources.';

/** Bundles the insertion code as the page global `injection`. */
async function bundleInjection() {
  const [{ output }] = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: { entry: fileURLToPath(new URL('../../src/injection.ts', import.meta.url)), name: 'injection', formats: ['iife'] },
    },
  });
  return output[0].code;
}

test('Firefox drafts the query without empty pastes, lost lines, or leftover text', { timeout: 60_000 }, async (t) => {
  const executablePath = process.env.FIREFOX_EXECUTABLE;
  const browser = await firefox.launch(executablePath ? { executablePath } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const script = await bundleInjection();

  for (const paste of ['handled', 'ignored']) for (const leftover of ['', 'A question left over from last week.']) {
    await page.setContent('<div id="editor" contenteditable="true" role="textbox"></div>');
    await page.addScriptTag({ content: script });
    const result = await page.evaluate(async ({ query, paste, leftover }) => {
      const editor = document.getElementById('editor');
      editor.innerText = leftover;
      const pasted = [];
      editor.addEventListener('paste', (event) => {
        pasted.push(event.clipboardData.getData('text/plain'));
        if (paste === 'ignored') return;
        event.preventDefault();
        editor.innerText += event.clipboardData.getData('text/plain');
      });
      const steps = [];
      const filled = await window.injection.injectQuery(editor, query, (method, outcome) => steps.push(`${method}:${outcome}`), { splitLines: true });
      const blocks = [...editor.children].filter((child) => child.tagName !== 'BR').map((child) => child.textContent);
      return { filled, pasted, steps, text: editor.innerText, blocks, matches: window.injection.draftMatches(editor, query) };
    }, { query, paste, leftover });
    const context = JSON.stringify({ paste, leftover, result });
    assert.ok(result.filled && result.matches, context);
    assert.deepEqual(result.pasted.filter((text) => text !== query), [], context);
    assert.doesNotMatch(result.text, /left over/, context);
    assert.deepEqual(result.text.split(/\n+/).filter(Boolean), query.split(/\n+/), context);
    // Without line splitting, Firefox puts every line in one paragraph.
    if (paste === 'ignored') assert.deepEqual(result.blocks, query.split('\n'), context);
  }
});
