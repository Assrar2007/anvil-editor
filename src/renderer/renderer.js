/* global monaco */
// Renderer: file tree, Monaco tabs, agent chat, approvals and settings.
const api = window.anvil;
const $ = (id) => document.getElementById(id);

const state = {
  root: null,
  editor: null,
  tabs: new Map(), // rel path -> { model, savedVersion }
  active: null,
  busy: false,
  current: null,   // { el, textEl, thinkingEl, text, thinking }
};

const LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  json: 'json', html: 'html', css: 'css', scss: 'scss', md: 'markdown', py: 'python', java: 'java', c: 'c',
  h: 'c', cpp: 'cpp', cs: 'csharp', go: 'go', rs: 'rust', php: 'php', rb: 'ruby', sh: 'shell', ps1: 'powershell',
  yml: 'yaml', yaml: 'yaml', xml: 'xml', sql: 'sql', kt: 'kotlin', swift: 'swift', toml: 'ini',
};
const langFor = (p) => LANG_BY_EXT[(p.split('.').pop() || '').toLowerCase()] || 'plaintext';

// ---------- markdown (small, escaped) ----------
function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function md(src) {
  const parts = src.split(/```/);
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const code = nl >= 0 ? part.slice(nl + 1) : part;
      return `<pre><code>${esc(code)}</code></pre>`;
    }
    return esc(part)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/^#{1,6} (.*)$/gm, '<b>$1</b>')
      .replace(/\n/g, '<br>');
  }).join('');
}

// ---------- file tree ----------
async function renderTree(container, rel, depth) {
  container.innerHTML = '';
  let entries;
  try { entries = await api.list(rel); } catch (e) { container.textContent = String(e.message || e); return; }
  for (const e of entries) {
    const node = document.createElement('div');
    node.className = 'node';
    node.style.paddingLeft = `${8 + depth * 14}px`;
    node.textContent = `${e.dir ? '▸' : ' '} ${e.name}`;
    node.title = e.path;
    container.appendChild(node);
    if (e.dir) {
      const kids = document.createElement('div');
      kids.className = 'children';
      container.appendChild(kids);
      node.onclick = async () => {
        const open = kids.classList.toggle('open');
        node.textContent = `${open ? '▾' : '▸'} ${e.name}`;
        if (open) await renderTree(kids, e.path, depth + 1);
      };
    } else {
      node.dataset.path = e.path;
      node.onclick = () => openFile(e.path);
    }
  }
}
async function refreshTree() {
  if (!state.root) return;
  await renderTree($('tree'), '.', 0);
  highlightTree();
}
function highlightTree() {
  document.querySelectorAll('.node').forEach((n) => n.classList.toggle('active', n.dataset.path === state.active));
}

// ---------- editor + tabs ----------
async function openFile(rel) {
  if (!state.tabs.has(rel)) {
    let text;
    try { text = await api.read(rel); } catch (e) { addMsg('error', `Cannot open ${rel}: ${e.message || e}`); return; }
    const model = monaco.editor.createModel(text, langFor(rel));
    const tab = { model, savedVersion: model.getAlternativeVersionId() };
    model.onDidChangeContent(() => renderTabs());
    state.tabs.set(rel, tab);
  }
  state.active = rel;
  state.editor.setModel(state.tabs.get(rel).model);
  $('welcome').hidden = true;
  renderTabs();
  highlightTree();
}
function closeTab(rel) {
  const tab = state.tabs.get(rel);
  if (!tab) return;
  if (isDirty(tab) && !confirm(`${rel} has unsaved changes. Close anyway?`)) return;
  tab.model.dispose();
  state.tabs.delete(rel);
  if (state.active === rel) {
    const next = [...state.tabs.keys()].pop() || null;
    state.active = null;
    if (next) openFile(next);
    else { state.editor.setModel(null); $('welcome').hidden = false; }
  }
  renderTabs();
}
const isDirty = (tab) => tab.model.getAlternativeVersionId() !== tab.savedVersion;
function renderTabs() {
  const bar = $('tabs');
  bar.innerHTML = '';
  for (const [rel, tab] of state.tabs) {
    const el = document.createElement('div');
    el.className = `tab${rel === state.active ? ' active' : ''}`;
    el.title = rel;
    el.innerHTML = `${isDirty(tab) ? '● ' : ''}${esc(rel.split(/[\\/]/).pop())}<span class="close">×</span>`;
    el.onclick = () => openFile(rel);
    el.querySelector('.close').onclick = (ev) => { ev.stopPropagation(); closeTab(rel); };
    bar.appendChild(el);
  }
}
async function saveActive() {
  const tab = state.tabs.get(state.active);
  if (!tab) return;
  await api.write(state.active, tab.model.getValue());
  tab.savedVersion = tab.model.getAlternativeVersionId();
  renderTabs();
}
// Reload open tabs that the agent changed on disk (only if they have no unsaved edits).
async function reloadFromDisk() {
  for (const [rel, tab] of state.tabs) {
    if (isDirty(tab)) continue;
    try {
      const text = await api.read(rel);
      if (text !== tab.model.getValue()) {
        tab.model.setValue(text);
        tab.savedVersion = tab.model.getAlternativeVersionId();
      }
    } catch { /* file deleted */ }
  }
  renderTabs();
}

// ---------- chat ----------
function addMsg(kind, html) {
  const el = document.createElement('div');
  el.className = `msg ${kind}`;
  if (kind === 'user') el.textContent = html; else el.innerHTML = html;
  $('messages').appendChild(el);
  $('messages').scrollTop = $('messages').scrollHeight;
  return el;
}
function ensureAssistant() {
  if (state.current) return state.current;
  const el = addMsg('assistant', '');
  const thinkingEl = document.createElement('details');
  thinkingEl.className = 'thinking';
  thinkingEl.hidden = true;
  thinkingEl.innerHTML = '<summary>Thinking</summary><div></div>';
  const body = document.createElement('div');
  el.append(thinkingEl, body);
  state.current = { el, body, thinkingEl, text: '', thinking: '' };
  return state.current;
}
function scrollChat() { $('messages').scrollTop = $('messages').scrollHeight; }
function setBusy(busy, status = '') {
  state.busy = busy;
  $('btn-send').disabled = busy;
  $('btn-stop').hidden = !busy;
  $('status').textContent = status;
}

async function sendPrompt() {
  const text = $('prompt').value.trim();
  if (!text || state.busy) return;
  if (!state.root) { addMsg('info', 'Open a folder first.'); return; }
  $('prompt').value = '';
  const context = state.active ? `\n\n(Currently open file in the editor: ${state.active})` : '';
  addMsg('user', text);
  state.current = null;
  setBusy(true, 'Thinking…');
  await api.send(text + context);
}

api.on.turnStart(() => { state.current = null; });
api.on.thinking((delta) => {
  const c = ensureAssistant();
  c.thinking += delta;
  c.thinkingEl.hidden = false;
  c.thinkingEl.querySelector('div').textContent = c.thinking;
  $('status').textContent = 'Thinking…';
  scrollChat();
});
api.on.text((delta) => {
  const c = ensureAssistant();
  c.text += delta;
  c.body.innerHTML = md(c.text);
  $('status').textContent = 'Writing…';
  scrollChat();
});
api.on.toolStart(({ name }) => { $('status').textContent = `Preparing ${name}…`; });
api.on.toolRun(({ name, input }) => {
  const c = ensureAssistant();
  const arg = input && (input.path || input.command || input.query || '');
  const line = document.createElement('div');
  line.className = 'tool';
  line.textContent = `⚙ ${name}${arg ? `  ${String(arg).slice(0, 120)}` : ''}`;
  c.el.appendChild(line);
  c.lastTool = line;
  $('status').textContent = `Running ${name}…`;
  scrollChat();
});
api.on.toolDone(({ isError }) => {
  const c = state.current;
  if (c && c.lastTool) { c.lastTool.textContent += isError ? '  ✗' : '  ✓'; if (isError) c.lastTool.classList.add('err'); }
});
api.on.info((m) => addMsg('info', esc(m)));
api.on.error((m) => addMsg('error', esc(m)));
api.on.done(() => { state.current = null; setBusy(false); });
api.on.fsChanged(() => { reloadFromDisk(); refreshTree(); });

// ---------- modal: approvals + settings ----------
let diffEditor = null;
function showModal(title, bodyHtml, { acceptLabel = 'Accept', rejectLabel = 'Reject' } = {}) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  $('modal-accept').textContent = acceptLabel;
  $('modal-reject').textContent = rejectLabel;
  $('modal').hidden = false;
  return new Promise((resolve) => {
    const done = (ok) => {
      $('modal').hidden = true;
      if (diffEditor) { diffEditor.dispose(); diffEditor = null; }
      $('modal-accept').onclick = $('modal-reject').onclick = null;
      resolve(ok);
    };
    $('modal-accept').onclick = () => done(true);
    $('modal-reject').onclick = () => done(false);
  });
}

api.on.approval(async (req) => {
  let ok;
  if (req.kind === 'write') {
    const p = showModal(`Agent wants to ${req.oldText ? 'edit' : 'create'} ${req.path}`, '<div class="diff" id="diff"></div>',
      { acceptLabel: 'Accept change', rejectLabel: 'Reject' });
    diffEditor = monaco.editor.createDiffEditor($('diff'), { theme: 'vs-dark', readOnly: true, automaticLayout: true, renderSideBySide: true });
    diffEditor.setModel({
      original: monaco.editor.createModel(req.oldText, langFor(req.path)),
      modified: monaco.editor.createModel(req.newText, langFor(req.path)),
    });
    $('status').textContent = 'Waiting for you to review a change…';
    ok = await p;
  } else {
    $('status').textContent = 'Waiting for you to approve a command…';
    ok = await showModal('Agent wants to run a command', `<pre>${esc(req.command)}</pre><p class="muted">Runs in PowerShell in the workspace folder.</p>`,
      { acceptLabel: 'Run', rejectLabel: 'Decline' });
  }
  await api.approve(req.id, ok);
  $('status').textContent = ok ? 'Working…' : 'Rejected - the agent will adjust.';
});

async function openSettings() {
  const s = await api.getSettings();
  const status = await api.mcpStatus();
  const keyState = s.hasKey ? 'saved (encrypted with Windows DPAPI)' : s.envKey ? 'using ANTHROPIC_API_KEY from the environment' : 'not set';
  const mcpRows = status.map((m) => `<li><b>${esc(m.name)}</b>: ${esc(m.status)}${m.toolCount ? ` · ${m.toolCount} tools` : ''}${m.error ? ` · ${esc(m.error)}` : ''}</li>`).join('') || '<li>None</li>';
  await showModal('Settings', `
    <label>Anthropic API key <span class="muted">(${keyState})</span></label>
    <input id="api-key" type="password" placeholder="sk-ant-… (leave empty to keep the current key)">
    <p class="muted">Get a key at platform.claude.com → API keys. Model: ${esc(s.model)}.</p>
    <label>MCP servers</label>
    <ul>${mcpRows}</ul>
    <p class="muted">Edit ${esc(s.mcpConfigPath)} to add servers, then restart Anvil.</p>`,
  { acceptLabel: 'Save', rejectLabel: 'Close' });
}
// Save the key when Settings' Save is clicked (capture phase: runs before the modal closes).
$('modal-accept').addEventListener('click', async () => {
  const input = document.getElementById('api-key');
  if (input && input.value.trim()) {
    await api.setKey(input.value.trim());
    addMsg('info', 'API key saved.');
  }
}, true);

function renderMcp(status) {
  const pill = $('mcp-status');
  const connected = status.filter((s) => s.status === 'connected');
  const tools = connected.reduce((n, s) => n + s.toolCount, 0);
  if (!status.length) { pill.textContent = 'MCP: none'; pill.className = 'pill'; return; }
  const failed = status.filter((s) => s.status === 'error');
  pill.textContent = `MCP: ${connected.map((s) => s.name).join(', ') || 'none'}${tools ? ` · ${tools} tools` : ''}${failed.length ? ` · ${failed.length} failed` : ''}`;
  pill.className = `pill ${failed.length ? 'err' : connected.length ? 'ok' : ''}`;
  pill.title = status.map((s) => `${s.name}: ${s.status}${s.error ? ` (${s.error})` : ''}`).join('\n');
}
api.on.mcpChanged(renderMcp);

// ---------- startup ----------
async function setWorkspace(root) {
  state.root = root;
  $('workspace-name').textContent = root || 'No folder open';
  $('workspace-name').className = root ? '' : 'muted';
  for (const tab of state.tabs.values()) tab.model.dispose();
  state.tabs.clear();
  state.active = null;
  if (state.editor) state.editor.setModel(null);
  $('welcome').hidden = false;
  renderTabs();
  $('messages').innerHTML = '';
  await refreshTree();
}

window.addEventListener('monaco-ready', async () => {
  state.editor = monaco.editor.create($('editor'), {
    theme: 'vs-dark', automaticLayout: true, fontSize: 14, minimap: { enabled: true }, model: null,
  });
  state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, saveActive);
  state.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL, () => $('prompt').focus());

  const s = await api.getSettings();
  $('model-name').textContent = s.model;
  renderMcp(await api.mcpStatus());
  await setWorkspace(await api.getWorkspace());
  if (!s.hasKey && !s.envKey) addMsg('info', 'Add your Anthropic API key in Settings to start using the agent.');
});

$('btn-open').onclick = async () => { const r = await api.openWorkspace(); if (r) await setWorkspace(r); };
$('btn-settings').onclick = openSettings;
$('btn-send').onclick = sendPrompt;
$('btn-stop').onclick = () => api.stop();
$('btn-new-chat').onclick = async () => { await api.reset(); $('messages').innerHTML = ''; state.current = null; setBusy(false); };
$('prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendPrompt(); }
});
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === 'l') { e.preventDefault(); $('prompt').focus(); }
  if (e.ctrlKey && e.key.toLowerCase() === 's') { e.preventDefault(); saveActive(); }
});
