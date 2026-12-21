const provider = document.body.dataset.provider;
const scenario = document.body.dataset.scenario;
const el = (id) => document.getElementById(id);
const editor = el('prompt-textarea');
const state = window.fixtureState = { sent: [], paste: 0, beforeInput: 0, nativeInput: 0, mode: false, opens: 0, voice: 0 };

const selectedIndicator = {
  chatgpt: '<span data-testid="deep-research-pill">Deep research selected</span>',
  claude: '<button aria-label="Research mode" aria-pressed="true">Research mode</button>',
  gemini: '<span class="gem-attachment-content"><button aria-label="close Deep research">×</button></span>',
};

function chooseResearch() {
  state.mode = true;
  if (provider === 'grok') el('deep').setAttribute('aria-pressed', 'true');
  else if (provider !== 'gemini' || scenario === 'changed-draft') {
    el('research').innerHTML = selectedIndicator[provider];
  }
  el('menu').replaceChildren();
  el('tools')?.setAttribute('aria-expanded', 'false');
}

if (scenario === 'existing-draft' && provider === 'gemini') editor.innerText = 'Existing draft from the account.';
if (scenario === 'duplicated-sample' && provider === 'chatgpt') {
  const sample = 'Compare two ways to reduce food waste at home.\nSummarize the evidence.';
  editor.innerText = sample + sample;
}
if (provider === 'grok') setTimeout(() => editor.setAttribute('contenteditable', 'true'), 250);
if (provider === 'grok' && scenario === 'supported') {
  el('model').insertAdjacentHTML('afterend', '<button id="deep" aria-label="DeepSearch" aria-pressed="false">DeepSearch</button>');
  el('deep').addEventListener('click', chooseResearch);
}
el('model')?.addEventListener('click', () => {
  state.opens++;
  el('menu').innerHTML = '<button role="menuitemcheckbox">Expert</button>';
});
el('voice')?.addEventListener('click', () => state.voice++);
function toggleTools() {
  if (el('tools').getAttribute('aria-expanded') === 'true') {
    el('tools').setAttribute('aria-expanded', 'false');
    el('menu').replaceChildren();
    return;
  }
  state.opens++;
  el('tools').setAttribute('aria-expanded', 'true');
  el('menu').innerHTML = {
    chatgpt: scenario === 'supported'
      ? '<button id="choice">Deep research Get detailed reports</button>' : '<button>Web search</button>',
    claude: '<div id="choice" data-testid="add-menu-research" role="menuitemcheckbox" aria-checked="false">Research</div>',
    gemini: '<gem-menu-item id="more" role="menuitem" tabindex="-1" aria-haspopup="menu" aria-expanded="false">More tools</gem-menu-item>',
  }[provider];
  el('choice')?.addEventListener('click', chooseResearch);
  el('more')?.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' || event.keyCode !== 39 || el('choice')) return;
    el('more').setAttribute('aria-expanded', 'true');
    el('menu').insertAdjacentHTML('beforeend',
      `<gem-menu-item id="choice" role="menuitemcheckbox" aria-checked="${state.mode}" aria-description="Get detailed reports">Deep research</gem-menu-item>`);
    el('choice').addEventListener('click', chooseResearch);
  });
}
if (provider === 'claude') {
  // The attachment trigger opens on ArrowDown, not on a click-only event.
  el('tools').addEventListener('keydown', (event) => { if (event.key === 'ArrowDown') toggleTools(); });
} else el('tools')?.addEventListener('click', toggleTools);
editor.addEventListener('paste', (event) => {
  state.paste++;
  // Cover native fallback and a paste handler that commits in a microtask.
  if (provider === 'grok' || (provider === 'gemini' && scenario === 'supported')) return;
  event.preventDefault();
  const text = event.clipboardData.getData('text/plain');
  queueMicrotask(() => {
    editor.innerText = scenario === 'changed-draft' && provider === 'gemini' ? text + '\n' + text
      : provider === 'chatgpt' ? editor.innerText + text : text;
  });
});
editor.addEventListener('beforeinput', () => state.beforeInput++);
editor.addEventListener('input', (event) => {
  if (event.isTrusted) state.nativeInput++;
});
el('send').addEventListener('click', () => {
  state.sent.push({ text: editor.innerText, mode: state.mode });
  editor.replaceChildren();
  el('research').insertAdjacentHTML('beforeend', '<button data-testid="stop-button" aria-label="Stop response">Stop</button>');
});
