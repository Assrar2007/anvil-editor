// The coding agent: a streaming manual tool loop on the Claude Messages API.
// A manual loop (not the tool runner) because every file write and shell
// command waits for the user's approval in the editor.
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const sdk = require('@anthropic-ai/sdk');

const Anthropic = sdk.default || sdk;

const MODEL = 'claude-opus-5-6';
const MAX_FILE_CHARS = 200_000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', 'build', '.venv', '__pycache__']);

const LOCAL_TOOLS = [
  {
    name: 'list_dir',
    description: 'List files and folders in a directory of the open workspace. Use "." for the workspace root.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Directory path relative to the workspace root' } },
      required: ['path'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file from the workspace.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File path relative to the workspace root' } },
      required: ['path'],
    },
  },
  {
    name: 'search_text',
    description: 'Search workspace files for a plain-text string (case-insensitive). Returns up to 100 matching lines as path:line: text.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search for' },
        path: { type: 'string', description: 'Optional sub-directory to search, relative to the workspace root' },
      },
      required: ['query'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file in the workspace with the full new contents. The user reviews a diff and must accept it before it is written.',
    eager_input_streaming: true,
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace root' },
        contents: { type: 'string', description: 'The complete new file contents' },
      },
      required: ['path', 'contents'],
    },
  },
  {
    name: 'run_command',
    description: 'Run a PowerShell command in the workspace root (e.g. npm test, git status). The user must approve it first. Output is truncated to 20,000 characters; timeout 120 s.',
    input_schema: {
      type: 'object',
      properties: { command: { type: 'string', description: 'The PowerShell command to run' } },
      required: ['command'],
    },
  },
];

const TOOL_SEARCH = { type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' };

function systemPrompt(root) {
  return [
    'You are Anvil, the coding agent built into the Anvil code editor.',
    `The user's open workspace is: ${root || '(no folder open)'}. All file tool paths are relative to it.`,
    'Work like a careful senior engineer: read the relevant files before changing them, make focused edits, and explain briefly what you changed and why.',
    'To change a file, call write_file with the complete new contents; the user sees a diff and accepts or rejects it. If a write is rejected, ask what they want instead.',
    'Use run_command for builds, tests and git. Prefer short, safe commands.',
    'MCP tools (for example the REA reverse-engineering server) are not listed up front: search for them with the tool search tool when a task needs them. Use REA to inspect built apps, binaries, websites and other shipped artifacts, cite the evidence it returns, and say what remains unknown.',
    'Only reverse engineer software the user owns, open-source projects, or CTF/practice targets.',
    'Keep replies concise and use Markdown code fences for code.',
  ].join('\n');
}

// Confine a model-supplied path to the workspace root.
function resolveInRoot(root, p) {
  if (!root) throw new Error('No folder is open in the editor.');
  const target = path.resolve(root, p || '.');
  const rel = path.relative(root, target);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('Path escapes the workspace root.');
  }
  return target;
}

// Eager input streaming turns off server-side validation, so check inputs here.
function validateInput(tool, input) {
  if (!input || typeof input !== 'object') return false;
  const required = tool.input_schema.required || [];
  return required.every((k) => typeof input[k] === 'string');
}

function searchText(root, dir, query) {
  const needle = query.toLowerCase();
  const results = [];
  const walk = (d) => {
    if (results.length >= 100) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (results.length >= 100) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile()) {
        let text;
        try {
          if (fs.statSync(full).size > 1_000_000) continue;
          text = fs.readFileSync(full, 'utf8');
        } catch { continue; }
        if (text.includes('\u0000')) continue; // binary
        text.split(/\r?\n/).forEach((line, i) => {
          if (results.length < 100 && line.toLowerCase().includes(needle)) {
            results.push(`${path.relative(root, full)}:${i + 1}: ${line.trim().slice(0, 200)}`);
          }
        });
      }
    }
  };
  walk(dir);
  return results.length ? results.join('\n') : 'No matches.';
}

function runCommand(root, command) {
  return new Promise((resolve) => {
    exec(command, { cwd: root, shell: 'powershell.exe', timeout: 120_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        let out = `exit code: ${err && typeof err.code === 'number' ? err.code : err ? 1 : 0}\n`;
        if (stdout) out += `stdout:\n${stdout}\n`;
        if (stderr) out += `stderr:\n${stderr}\n`;
        if (err && err.killed) out += '(timed out after 120 s)\n';
        resolve(out.length > 20_000 ? out.slice(0, 20_000) + '\n...(truncated)' : out);
      });
  });
}

class Agent {
  /**
   * @param {object} deps
   * @param {() => string|null} deps.getRoot  current workspace folder
   * @param {() => object} deps.getClientOptions  options for new Anthropic(...)
   * @param {import('./mcp').McpManager} deps.mcp
   * @param {(event: string, payload: any) => void} deps.emit  send to the renderer
   * @param {(req: object) => Promise<boolean>} deps.requestApproval
   */
  constructor(deps) {
    this.deps = deps;
    this.messages = [];
    this.stream = null;
    this.busy = false;
  }

  reset() {
    this.stop();
    this.messages = [];
  }

  stop() {
    if (this.stream) this.stream.abort();
  }

  async executeLocal(name, input) {
    const root = this.deps.getRoot();
    switch (name) {
      case 'list_dir': {
        const dir = resolveInRoot(root, input.path);
        return fs.readdirSync(dir, { withFileTypes: true })
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .join('\n') || '(empty)';
      }
      case 'read_file': {
        const file = resolveInRoot(root, input.path);
        const text = fs.readFileSync(file, 'utf8');
        return text.length > MAX_FILE_CHARS ? text.slice(0, MAX_FILE_CHARS) + '\n...(truncated)' : text;
      }
      case 'search_text':
        return searchText(root, resolveInRoot(root, input.path || '.'), input.query);
      case 'write_file': {
        const file = resolveInRoot(root, input.path);
        const oldText = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const approved = await this.deps.requestApproval({
          kind: 'write', path: path.relative(root, file), oldText, newText: input.contents,
        });
        if (!approved) return 'The user rejected this change. The file was not modified.';
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, input.contents, 'utf8');
        this.deps.emit('fs:changed', { path: file });
        return `Wrote ${path.relative(root, file)} (${input.contents.length} characters).`;
      }
      case 'run_command': {
        if (!root) throw new Error('No folder is open in the editor.');
        const approved = await this.deps.requestApproval({ kind: 'command', command: input.command });
        if (!approved) return 'The user declined to run this command.';
        const out = await runCommand(root, input.command);
        this.deps.emit('fs:changed', { path: root });
        return out;
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }

  async runTool(block) {
    const local = LOCAL_TOOLS.find((t) => t.name === block.name);
    try {
      if (local) {
        if (!validateInput(local, block.input)) {
          return { type: 'tool_result', tool_use_id: block.id, is_error: true,
            content: JSON.stringify({ INVALID_JSON: JSON.stringify(block.input) }) };
        }
        const out = await this.executeLocal(block.name, block.input);
        return { type: 'tool_result', tool_use_id: block.id, content: out };
      }
      if (this.deps.mcp.has(block.name)) {
        const { content, isError } = await this.deps.mcp.call(block.name, block.input);
        return { type: 'tool_result', tool_use_id: block.id, content, is_error: isError };
      }
      return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: `Unknown tool ${block.name}` };
    } catch (err) {
      return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: String(err.message || err) };
    }
  }

  async send(userText) {
    if (this.busy) throw new Error('The agent is already working.');
    this.busy = true;
    const { emit } = this.deps;
    const client = new Anthropic(this.deps.getClientOptions());
    const mcpTools = this.deps.mcp.claudeTools();
    const tools = mcpTools.length ? [...LOCAL_TOOLS, TOOL_SEARCH, ...mcpTools] : LOCAL_TOOLS;
    this.messages.push({ role: 'user', content: userText });
    let jsonRetries = 0;

    try {
      while (true) {
        emit('agent:turn-start', {});
        this.stream = client.beta.messages.stream({
          model: MODEL,
          max_tokens: 64000,
          system: systemPrompt(this.deps.getRoot()),
          thinking: { type: 'adaptive', display: 'summarized' },
          output_config: { effort: 'high' },
          // If a safety classifier declines, the API retries on a fallback model in the same call.
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          tools,
          messages: this.messages,
        });
        this.stream.on('streamEvent', (event) => {
          if (event.type === 'content_block_delta') {
            if (event.delta.type === 'text_delta') emit('agent:text', event.delta.text);
            else if (event.delta.type === 'thinking_delta') emit('agent:thinking', event.delta.thinking);
          } else if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
            emit('agent:tool-start', { name: event.content_block.name });
          }
        });

        let message;
        try {
          message = await this.stream.finalMessage();
          jsonRetries = 0;
        } catch (err) {
          if (err instanceof Anthropic.APIUserAbortError) {
            emit('agent:info', 'Stopped.');
            const last = this.messages[this.messages.length - 1];
            if (last && last.role === 'user' && typeof last.content === 'string') this.messages.pop();
            return;
          }
          const noCredentials = /credential|api[ _-]?key|authToken|authentication/i.test(String(err && err.message));
          if (err instanceof Anthropic.APIError || noCredentials || jsonRetries++ >= 2) throw err;
          emit('agent:info', 'Tool input could not be parsed or the connection dropped; retrying this turn.');
          continue;
        }

        if (message.stop_reason === 'end_turn') { this.messages.push({ role: 'assistant', content: message.content }); break; }
        if (message.stop_reason === 'refusal') {
          emit('agent:info', 'Claude declined this request.');
          this.messages.pop();
          break;
        }
        if (message.stop_reason === 'pause_turn') {
          this.messages.push({ role: 'assistant', content: message.content });
          continue;
        }
        if (message.stop_reason !== 'tool_use') {
          emit('agent:info', `Stopped early (${message.stop_reason}). Send a message to continue.`);
          this.messages.push({ role: 'assistant', content: message.content });
          break;
        }

        this.messages.push({ role: 'assistant', content: message.content });
        const toolUses = message.content.filter((b) => b.type === 'tool_use');
        const results = [];
        for (const block of toolUses) {
          emit('agent:tool-run', { name: block.name, input: block.input });
          const result = await this.runTool(block);
          emit('agent:tool-done', { name: block.name, isError: Boolean(result.is_error) });
          results.push(result);
        }
        // All results for one assistant turn go back in a single user message.
        this.messages.push({ role: 'user', content: results });
      }
    } catch (err) {
      let msg = String(err.message || err);
      if (err instanceof Anthropic.AuthenticationError) msg = 'Invalid or missing Anthropic API key. Open Settings and add one.';
      else if (err instanceof Anthropic.RateLimitError) msg = 'Rate limited by the Claude API. Wait a moment and try again.';
      else if (err instanceof Anthropic.APIError) msg = `Claude API error ${err.status}: ${err.message}`;
      else if (/credential|api key|apiKey|authentication/i.test(msg)) msg = 'No Anthropic credentials found. Open Settings and add an API key.';
      emit('agent:error', msg);
      // Drop a dangling user turn so the conversation stays valid.
      const last = this.messages[this.messages.length - 1];
      if (last && last.role === 'user' && typeof last.content === 'string') this.messages.pop();
    } finally {
      this.stream = null;
      this.busy = false;
      emit('agent:done', {});
    }
  }
}

module.exports = { Agent, MODEL };
