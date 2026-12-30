// MCP client manager: starts the stdio MCP servers listed in mcp.json (REA by default)
// and exposes their tools to the agent.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const TOOL_CALL_TIMEOUT_MS = 10 * 60 * 1000; // REA analyses (Ghidra) can take minutes

// Claude tool names must match ^[a-zA-Z0-9_-]{1,64}$
function toClaudeName(server, tool) {
  const raw = `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (raw.length <= 64) return raw;
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
  return `${raw.slice(0, 55)}_${hash}`;
}

// First run: copy the MCP servers already configured for Cursor (REA lives there).
function loadOrSeedConfig(configPath) {
  if (!fs.existsSync(configPath)) {
    let servers = {};
    const cursorConfig = path.join(os.homedir(), '.cursor', 'mcp.json');
    try {
      servers = JSON.parse(fs.readFileSync(cursorConfig, 'utf8')).mcpServers || {};
    } catch { /* no Cursor config: start empty */ }
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: servers }, null, 2));
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers || {};
}

class McpManager {
  constructor(configPath, log = console.log) {
    this.configPath = configPath;
    this.log = log;
    this.servers = new Map(); // name -> { client, status, error, toolCount }
    this.tools = new Map();   // claudeName -> { server, name, description, inputSchema }
  }

  async startAll() {
    const config = loadOrSeedConfig(this.configPath);
    await Promise.all(Object.entries(config).map(([name, cfg]) => this.start(name, cfg)));
  }

  async start(name, cfg) {
    const entry = { client: null, status: 'connecting', error: null, toolCount: 0 };
    this.servers.set(name, entry);
    try {
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args || [],
        env: { ...process.env, ...(cfg.env || {}) },
        stderr: 'ignore',
      });
      const client = new Client({ name: 'anvil-editor', version: '0.1.0' });
      await client.connect(transport);
      entry.client = client;

      let cursor;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        for (const t of page.tools) {
          this.tools.set(toClaudeName(name, t.name), {
            server: name,
            name: t.name,
            description: t.description || '',
            inputSchema: t.inputSchema || { type: 'object', properties: {} },
          });
          entry.toolCount++;
        }
        cursor = page.nextCursor;
      } while (cursor);

      entry.status = 'connected';
      this.log(`[mcp] ${name}: connected, ${entry.toolCount} tools`);
    } catch (err) {
      entry.status = 'error';
      entry.error = String(err && err.message ? err.message : err);
      this.log(`[mcp] ${name}: failed - ${entry.error}`);
    }
  }

  status() {
    return [...this.servers.entries()].map(([name, s]) => ({
      name, status: s.status, error: s.error, toolCount: s.toolCount,
    }));
  }

  // Tool definitions for the Claude API. They are deferred: Claude finds them
  // through the tool search tool, so hundreds of REA tools don't fill the context.
  claudeTools() {
    return [...this.tools.entries()].map(([claudeName, t]) => ({
      name: claudeName,
      description: `[MCP server: ${t.server}] ${t.description}`.slice(0, 4000),
      input_schema: t.inputSchema.type === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      defer_loading: true,
    }));
  }

  has(claudeName) {
    return this.tools.has(claudeName);
  }

  // Returns { content: ToolResultBlockParam content, isError }
  async call(claudeName, args) {
    const t = this.tools.get(claudeName);
    const server = t && this.servers.get(t.server);
    if (!server || !server.client) {
      return { content: `MCP server for ${claudeName} is not connected`, isError: true };
    }
    const result = await server.client.callTool(
      { name: t.name, arguments: args || {} },
      undefined,
      { timeout: TOOL_CALL_TIMEOUT_MS },
    );
    const blocks = [];
    for (const c of result.content || []) {
      if (c.type === 'text') blocks.push({ type: 'text', text: c.text });
      else if (c.type === 'image') {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } });
      } else blocks.push({ type: 'text', text: JSON.stringify(c) });
    }
    if (result.structuredContent && blocks.length === 0) {
      blocks.push({ type: 'text', text: JSON.stringify(result.structuredContent) });
    }
    if (blocks.length === 0) blocks.push({ type: 'text', text: '(no output)' });
    return { content: blocks, isError: Boolean(result.isError) };
  }

  async closeAll() {
    await Promise.all([...this.servers.values()].map((s) => s.client && s.client.close().catch(() => {})));
  }
}

module.exports = { McpManager };
