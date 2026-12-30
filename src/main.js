// Electron main process: window, workspace file access, settings, agent and MCP wiring.
const { app, BrowserWindow, ipcMain, dialog, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Agent, MODEL } = require('./agent');
const { McpManager } = require('./mcp');

let win = null;
let root = null; // open workspace folder
const userData = () => app.getPath('userData');
const settingsPath = () => path.join(userData(), 'settings.json');

// ---------- settings (API key encrypted with the OS keychain via safeStorage) ----------
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); } catch { return {}; }
}
function writeSettings(s) {
  fs.mkdirSync(userData(), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2));
}
function getApiKey() {
  const s = readSettings();
  if (!s.apiKeyEnc || !safeStorage.isEncryptionAvailable()) return null;
  try { return safeStorage.decryptString(Buffer.from(s.apiKeyEnc, 'base64')); } catch { return null; }
}

// ---------- workspace helpers ----------
function inRoot(p) {
  if (!root) throw new Error('No folder open');
  const target = path.resolve(root, p);
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Path outside workspace');
  return target;
}

const send = (channel, payload) => { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); };

// ---------- MCP + agent ----------
const mcp = new McpManager(path.join(app.getPath('userData'), 'mcp.json'), (m) => console.log(m));
const pendingApprovals = new Map();

const agent = new Agent({
  getRoot: () => root,
  getClientOptions: () => {
    const key = getApiKey();
    return key ? { apiKey: key } : {}; // otherwise ANTHROPIC_API_KEY / `ant auth login` profile
  },
  mcp,
  emit: send,
  requestApproval: (req) => new Promise((resolve) => {
    const id = crypto.randomUUID();
    pendingApprovals.set(id, resolve);
    send('agent:approval', { id, ...req });
  }),
});

// ---------- IPC ----------
ipcMain.handle('workspace:open', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  return setRoot(r.filePaths[0]);
});
ipcMain.handle('workspace:get', () => root);

ipcMain.handle('fs:list', (_e, rel) => {
  const dir = inRoot(rel || '.');
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.name !== '.git')
    .map((e) => ({ name: e.name, path: path.relative(root, path.join(dir, e.name)), dir: e.isDirectory() }))
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
});
ipcMain.handle('fs:read', (_e, rel) => fs.readFileSync(inRoot(rel), 'utf8'));
ipcMain.handle('fs:write', (_e, rel, text) => { fs.writeFileSync(inRoot(rel), text, 'utf8'); return true; });

ipcMain.handle('settings:get', () => ({
  hasKey: Boolean(getApiKey()),
  envKey: Boolean(process.env.ANTHROPIC_API_KEY),
  model: MODEL,
  mcpConfigPath: mcp.configPath,
}));
ipcMain.handle('settings:setKey', (_e, key) => {
  const s = readSettings();
  if (!key) delete s.apiKeyEnc;
  else {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available');
    s.apiKeyEnc = safeStorage.encryptString(key.trim()).toString('base64');
  }
  writeSettings(s);
  return true;
});

ipcMain.handle('mcp:status', () => mcp.status());

ipcMain.handle('agent:send', (_e, text) => { agent.send(text); return true; });
ipcMain.handle('agent:stop', () => {
  agent.stop();
  for (const resolve of pendingApprovals.values()) resolve(false);
  pendingApprovals.clear();
  return true;
});
ipcMain.handle('agent:reset', () => { agent.reset(); return true; });
ipcMain.handle('agent:approve', (_e, id, approved) => {
  const resolve = pendingApprovals.get(id);
  if (resolve) { pendingApprovals.delete(id); resolve(Boolean(approved)); }
  return true;
});

function setRoot(dir) {
  root = path.resolve(dir);
  const s = readSettings();
  s.lastWorkspace = root;
  writeSettings(s);
  agent.reset();
  return root;
}

// ---------- window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 920,
    title: 'Anvil',
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // keep streaming agent output while the window is unfocused
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.log(`[renderer] ${message}`);
  });

  // ANVIL_SELFTEST=<png path>: report UI state, save a screenshot, then quit.
  if (process.env.ANVIL_SELFTEST) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      if (process.env.ANVIL_SELFTEST_OPEN) {
        await win.webContents.executeJavaScript(
          `openFile(${JSON.stringify(process.env.ANVIL_SELFTEST_OPEN)}).then(() => new Promise((r) => setTimeout(r, 1500)))`);
      }
      const report = await win.webContents.executeJavaScript(`({
        modalOpen: !document.getElementById('modal').hidden,
        welcomeVisible: getComputedStyle(document.getElementById('welcome')).display !== 'none',
        tabs: document.querySelectorAll('.tab').length,
        monaco: typeof monaco !== 'undefined',
        treeNodes: document.querySelectorAll('.node').length,
        mcp: document.getElementById('mcp-status').textContent,
        messages: document.getElementById('messages').innerText.slice(0, 200)
      })`);
      const out = process.env.ANVIL_SELFTEST;
      fs.writeFileSync(`${out}.json`, JSON.stringify(report, null, 2));
      try {
        const timeout = new Promise((r) => setTimeout(() => r(null), 8000));
        const image = await Promise.race([win.capturePage(), timeout]);
        if (image) fs.writeFileSync(out, image.toPNG());
        else fs.appendFileSync(`${out}.json`, '\nscreenshot timed out');
      } catch (err) {
        fs.appendFileSync(`${out}.json`, `\nscreenshot failed: ${err.message}`);
      }
      app.exit(0);
    }, 12000));
  }
}

app.whenReady().then(async () => {
  const argDir = process.argv.slice(app.isPackaged ? 1 : 2).find((a) => !a.startsWith('-') && fs.existsSync(a));
  const last = readSettings().lastWorkspace;
  if (argDir) setRoot(argDir);
  else if (last && fs.existsSync(last)) root = last;
  createWindow();
  await mcp.startAll();
  send('mcp:changed', mcp.status());
});

app.on('window-all-closed', async () => {
  // Give MCP servers a moment to shut down, but never hang on exit.
  await Promise.race([mcp.closeAll(), new Promise((r) => setTimeout(r, 3000))]);
  app.exit(0);
});
