const provider = document.body.dataset.provider;
const scenario = document.body.dataset.scenario;
const el = (id) => document.getElementById(id);
const editor = el('prompt-textarea');
const state = window.fixtureState = { sent: [], paste: 0, beforeInput: 0, nativeInput: 0, mode: false, opens: 0, voice: 0 };

function addChatGptPlan() {
  const frame = document.createElement('iframe');
  frame.title = 'Deep research';
  frame.src = 'https://connector-id-dfbccc248e43b6fe7d187129e21b5ec8.web-sandbox.oaiusercontent.com/?app=skybridge';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  el('research').append(frame);
}
if (provider === 'chatgpt' && location.pathname === '/c/manual-plan') addChatGptPlan();
const stopControl = '<button data-testid="stop-button" aria-label="Stop response">Stop</button>';
if (provider === 'claude' && location.pathname === '/chat/reloaded') {
  el('research').innerHTML = '<div data-testid="user-message"></div>' + stopControl;
  el('research').firstChild.innerText = sessionStorage.getItem('sent');
}

let geminiCanSend = false;
function syncGeminiSend() {
  el('send').disabled = !geminiCanSend || document.visibilityState !== 'visible';
}
function enableGeminiSend() {
  geminiCanSend = true;
  syncGeminiSend();
}
if (provider === 'gemini') document.addEventListener('visibilitychange', syncGeminiSend);

const selectedIndicator = {
  claude: '<button aria-label="Research mode" aria-pressed="true">Research mode</button>',
  gemini: '<gem-button class="selected-item-gem-button"><button aria-label="Deselect Deep research">×</button></gem-button>',
};

function chooseResearch() {
  state.mode = true;
  if (provider === 'grok') el('deep').setAttribute('aria-pressed', 'true');
  else if (provider === 'chatgpt') {
    editor.insertAdjacentHTML('beforeend', ' <span contenteditable="false" app-mention-name="deep-research" app-mention-path="app://connector_openai_deep_research">Deep research</span>');
  } else if (provider === 'claude' || ['supported', 'leftover-draft', 'changed-draft'].includes(scenario)) {
    el('research').innerHTML = selectedIndicator[provider];
  }
  el('menu').replaceChildren();
  el('tools')?.setAttribute('aria-expanded', 'false');
}

// Deep research is offered only while the picker reads Default at its lowest effort.
const efforts = ['none', 'medium', 'high'];
const picker = state.picker = { model: 'Astra', level: 2 };
const instant = () => picker.model === 'Default' && picker.level === 0;
if (provider === 'chatgpt' && ['supported', 'closing-picker', 'leftover-draft', 'plan-start'].includes(scenario)) {
  el('tools').insertAdjacentHTML('afterend', '<button id="reasoning" aria-label="Select ChatGPT model" aria-haspopup="menu" aria-expanded="false" data-selected-reasoning-effort="high">Astra High</button>');
  const model = el('reasoning');
  const closePicker = () => {
    model.setAttribute('aria-expanded', 'false');
    el('menu').replaceChildren();
    el('menu').removeAttribute('role');
  };
  model.addEventListener('pointerdown', () => {
    model.setAttribute('aria-expanded', 'true');
    el('menu').setAttribute('role', 'menu');
    el('menu').innerHTML = `<div id="list" role="menuitem" data-model-picker-view-toggle="true">Select model</div>
      <div id="choices" aria-hidden="true" inert>${['Default', 'Astra'].map((name) => (
    `<div role="menuitemradio" aria-checked="${picker.model === name}" tabindex="-1">${name}</div>`)).join('')}</div>
      <div id="power" role="menuitem" data-reasoning-slider="true" tabindex="-1">Power <span role="slider" aria-valuenow="${picker.level}">${picker.level}</span></div>`;
    const choices = el('choices');
    const showChoices = (shown) => {
      choices.toggleAttribute('aria-hidden', !shown);
      if (!shown) choices.setAttribute('aria-hidden', 'true');
      choices.inert = !shown;
    };
    el('list').addEventListener('click', () => showChoices(true));
    for (const choice of choices.children) {
      choice.addEventListener('click', () => {
        if (choices.inert) return;
        picker.model = choice.textContent;
        for (const item of choices.children) item.setAttribute('aria-checked', String(item === choice));
        showChoices(false);
        if (scenario === 'closing-picker') closePicker();
      });
    }
    el('power').addEventListener('keydown', (event) => {
      if (event.key === 'Escape') return closePicker();
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!step || (step < 0 && picker.model !== 'Default')) return;
      picker.level = Math.min(2, Math.max(0, picker.level + step));
      el('power').querySelector('[role="slider"]').setAttribute('aria-valuenow', String(picker.level));
      model.setAttribute('data-selected-reasoning-effort', efforts[picker.level]);
    });
  });
}

if (scenario === 'existing-draft' && provider === 'gemini') {
  editor.innerText = 'Existing draft from the account.';
  enableGeminiSend();
}
if (scenario === 'leftover-draft') editor.innerText = 'A question left over from last week.';
if (scenario === 'duplicated-sample' && provider === 'chatgpt') {
  const sample = 'Compare two ways to reduce food waste at home.\nSummarize the evidence.';
  editor.innerText = sample + sample;
}
if (provider === 'grok') setTimeout(() => editor.setAttribute('contenteditable', 'true'), 250);
if (provider === 'grok' && ['supported', 'leftover-draft', 'stuck', 'completed-reports', 'late-proof'].includes(scenario)) {
  el('model').insertAdjacentHTML('afterend', '<button id="deep" aria-label="DeepSearch" aria-pressed="false">DeepSearch</button>');
  el('deep').addEventListener('click', chooseResearch);
}
el('model')?.addEventListener('click', () => {
  state.opens++;
  el('model').setAttribute('aria-expanded', 'true');
  el('menu').innerHTML = scenario === 'expert-fallback'
    ? '<div id="expert" role="menuitemcheckbox" aria-checked="false" tabindex="-1">Expert</div>'
    : '<div role="menuitemcheckbox" aria-checked="true">Fast</div>';
  el('expert')?.addEventListener('click', () => {
    state.mode = true;
    el('model').textContent = 'Expert';
    el('model').setAttribute('aria-label', 'Model: Expert');
    el('model').setAttribute('aria-expanded', 'false');
    el('menu').replaceChildren();
  });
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
    chatgpt: instant()
      ? '<button id="choice" data-plugin-impression-id="connector_openai_deep_research"><span>Deep research</span><span>Get a detailed report</span></button>'
      : '<button>Web search</button>',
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
  el('tools').addEventListener('pointerdown', (event) => { if (event.button === 0 && event.isPrimary) toggleTools(); });
} else el('tools')?.addEventListener('click', toggleTools);
editor.addEventListener('paste', (event) => {
  state.paste++;
  // Cover native fallback and a paste handler that commits in a microtask.
  if (provider === 'grok' || (provider === 'gemini' && ['supported', 'leftover-draft'].includes(scenario))) return;
  event.preventDefault();
  const text = event.clipboardData.getData('text/plain');
  queueMicrotask(() => {
    editor.innerText = scenario === 'changed-draft' && provider === 'gemini' ? text + '\n' + text
      : provider === 'chatgpt' || scenario === 'leftover-draft' ? editor.innerText.trim() + text : text;
    if (provider === 'gemini') setTimeout(enableGeminiSend, 700);
  });
});
editor.addEventListener('beforeinput', () => state.beforeInput++);
editor.addEventListener('input', (event) => {
  if (event.isTrusted) state.nativeInput++;
  if (provider === 'gemini') setTimeout(enableGeminiSend, 700);
});
el('send').addEventListener('click', () => {
  const mention = editor.querySelector('[app-mention-name="deep-research"]');
  const text = mention ? editor.innerText.slice(0, -mention.innerText.length).trimEnd() : editor.innerText;
  state.sent.push({ text, mode: state.mode });
  editor.replaceChildren();
  if (provider === 'claude' && scenario === 'late-proof') {
    sessionStorage.setItem('sent', text);
    history.pushState(null, '', '/chat/reloaded');
    setTimeout(() => location.reload(), 500);
  } else if (provider === 'grok' && scenario === 'late-proof') {
    history.pushState(null, '', '/c/slow-chat');
    setTimeout(() => el('research').insertAdjacentHTML('beforeend', stopControl), 18_000);
  } else if (provider === 'chatgpt' && scenario === 'plan-start') {
    history.pushState(null, '', '/c/fan-out-plan');
    addChatGptPlan();
  } else if (provider === 'claude' && scenario === 'completed-reports') {
    history.pushState(null, '', '/chat/claude-final-report');
    el('research').innerHTML = `<div data-testid="assistant-message" data-is-streaming="false">
      <button data-cds="CardLink" aria-label="Topic: Research complete, 40 sources. Open research panel.">Research complete</button>
      <p>Claude’s brief conversation summary.</p>
      <span role="button" data-testid="artifact-card-open" aria-label="View Claude’s full report">Claude’s full report</span>
      <div data-testid="message-actions" role="toolbar"><button data-testid="action-bar-copy" aria-label="Copy">Copy</button></div>
    </div>`;
    document.querySelector('[data-testid="artifact-card-open"]').addEventListener('click', () => {
      el('research').insertAdjacentHTML('beforeend', `<div role="region" aria-label="Artifact panel: Claude’s full report">
        <div role="group" aria-label="Claude’s full report"><div class="standard-markdown"><h1>Claude’s full report</h1>
        <p>The artifact expands on the research findings and provides a source with the complete methodology.</p>
        <a href="https://example.com/claude-evidence">Claude evidence</a></div></div>
      </div>`);
    }, { once: true });
  } else if (provider === 'grok' && scenario === 'completed-reports') {
    history.pushState(null, '', '/c/grok-final-report');
    el('research').innerHTML = `<div role="log" data-testid="chat-transcript-scroller" aria-busy="false">
      <span>Thinking</span>
      <div id="response-grok-report"><div data-testid="assistant-message" role="article">
        <h1>Grok’s finished report</h1><p>This response compares the observations and traces them back to the cited research.</p>
        <a href="https://example.com/grok-evidence">Grok evidence</a></div>
        <div data-testid="response-footer-actions"><button data-testid="conversation-response-sources" aria-haspopup="dialog" aria-expanded="false">1 source</button><div role="toolbar" aria-label="Response actions">
          <button aria-label="Copy response">Copy response</button>
        </div></div>
      </div>
    </div>`;
    const toggle = document.querySelector('[data-testid="conversation-response-sources"]');
    toggle.addEventListener('click', () => {
      const existing = el('grok-response-sources');
      if (existing) {
        existing.remove();
        toggle.setAttribute('aria-expanded', 'false');
        toggle.removeAttribute('aria-controls');
        return;
      }
      toggle.setAttribute('aria-expanded', 'true');
      toggle.setAttribute('aria-controls', 'grok-response-sources');
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog" id="grok-response-sources"><a href="https://example.com/grok-popover-source">Grok’s popup source</a></div>');
    });
  } else if (provider === 'gemini' && scenario === 'completed-reports') {
    history.pushState(null, '', '/app/gemini-final-report');
    el('research').innerHTML = `<model-response><p>Gemini’s brief conversation summary.</p>
      <immersive-entry-chip><gem-processing-card class="completed"><span class="card-title">Gemini’s research card</span></gem-processing-card></immersive-entry-chip>
    </model-response>`;
    document.querySelector('gem-processing-card').addEventListener('click', () => {
      if (document.querySelector('deep-research-immersive-panel')) return;
      el('research').insertAdjacentHTML('beforeend', `<deep-research-immersive-panel><h2>Gemini’s research card</h2>
        <div id="extended-response-markdown-content" aria-busy="false"><h1>Gemini’s full report</h1><p>Gemini’s artifact contains the full research findings.</p>
        <table><thead><tr><th>Study</th><th>Result</th></tr></thead><tbody><tr><td>Trial</td><td>Verified</td></tr></tbody></table></div>
        <deep-research-source-lists><collapsible-button data-test-id="used-sources-button"><button aria-expanded="false">Sources used in the report</button></collapsible-button>
        <div class="used-sources" hidden><a href="https://example.com/gemini-used-source">Gemini used study</a></div>
        <div class="unused-sources"><a href="https://example.com/gemini-unused-source">Gemini unused study</a></div></deep-research-source-lists>
      </deep-research-immersive-panel>`);
      const toggle = document.querySelector('[data-test-id="used-sources-button"] button');
      toggle.addEventListener('click', () => {
        const list = document.querySelector('.used-sources');
        list.hidden = !list.hidden;
        toggle.setAttribute('aria-expanded', String(!list.hidden));
      });
    });
  } else {
    el('research').insertAdjacentHTML('beforeend', stopControl);
  }
  const prompt = document.createElement(provider === 'gemini' ? 'user-query' : 'div');
  if (provider === 'chatgpt') prompt.setAttribute('data-message-author-role', 'user');
  else if (provider !== 'gemini') prompt.setAttribute('data-testid', 'user-message');
  prompt.innerText = text;
  el('research').prepend(prompt);
});
