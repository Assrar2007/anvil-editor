// Smoke test: connect to the MCP servers from ~/.cursor/mcp.json (REA), list tools,
// check the Claude tool names, and call one read-only REA tool.
const os = require('os');
const path = require('path');
const fs = require('fs');
const { McpManager } = require('../src/mcp');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anvil-mcp-'));
  const mgr = new McpManager(path.join(tmp, 'mcp.json'));
  await mgr.startAll();
  console.log('status:', JSON.stringify(mgr.status()));

  const tools = mgr.claudeTools();
  const bad = tools.filter((t) => !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name));
  console.log(`claude tools: ${tools.length}, invalid names: ${bad.length}`);
  console.log('sample:', tools.slice(0, 5).map((t) => t.name).join(', '));

  const pick = tools.find((t) => /search_guidance/.test(t.name)) || tools.find((t) => /doctor|readiness|session/.test(t.name));
  if (pick) {
    const args = /search_guidance/.test(pick.name) ? { query: 'electron app' } : {};
    const r = await mgr.call(pick.name, args);
    const text = r.content.map((c) => c.text || '').join(' ').slice(0, 300);
    console.log(`call ${pick.name}: isError=${r.isError} -> ${text}`);
  }
  await mgr.closeAll();
  process.exit(bad.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
