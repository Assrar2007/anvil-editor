// Safe bridge between the renderer and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('anvil', {
  openWorkspace: () => ipcRenderer.invoke('workspace:open'),
  getWorkspace: () => ipcRenderer.invoke('workspace:get'),
  list: (rel) => ipcRenderer.invoke('fs:list', rel),
  read: (rel) => ipcRenderer.invoke('fs:read', rel),
  write: (rel, text) => ipcRenderer.invoke('fs:write', rel, text),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setKey: (key) => ipcRenderer.invoke('settings:setKey', key),
  mcpStatus: () => ipcRenderer.invoke('mcp:status'),
  send: (text) => ipcRenderer.invoke('agent:send', text),
  stop: () => ipcRenderer.invoke('agent:stop'),
  reset: () => ipcRenderer.invoke('agent:reset'),
  approve: (id, ok) => ipcRenderer.invoke('agent:approve', id, ok),
  on: {
    text: on('agent:text'),
    thinking: on('agent:thinking'),
    turnStart: on('agent:turn-start'),
    toolStart: on('agent:tool-start'),
    toolRun: on('agent:tool-run'),
    toolDone: on('agent:tool-done'),
    info: on('agent:info'),
    error: on('agent:error'),
    done: on('agent:done'),
    approval: on('agent:approval'),
    fsChanged: on('fs:changed'),
    mcpChanged: on('mcp:changed'),
  },
});
