// @ts-check
// Claude Code on this computer: each request runs the installed `claude` command in print mode and reads its JSON
// answer. It signs in the way Claude Code does (your claude.ai account, or whatever `claude` is set up with), so no API
// key is needed here. It is a development route, like the direct public APIs: refused when NODE_ENV=production.
//
//   const provider = createProvider('claude-code');                 // runs `claude`, or $CLAUDE_CODE_COMMAND
//   const reply = await complete(provider, { model: 'claude-sonnet-5-5', system: 'Be brief.',
//     messages: [{ role: 'user', content: 'What is a token?' }] });
//
// What it runs, per request (the prompt goes in on stdin):
//   claude -p --output-format json --tools "" --no-session-persistence --strict-mcp-config
//          [--system-prompt <system>] [--model <model>]
//
// - `--tools ""` turns off every built-in tool, and `--strict-mcp-config` loads no MCP server: the model answers in
//   text and cannot read, write or run anything on this computer. It runs in an empty folder of its own, so no
//   project's CLAUDE.md is read.
// - Tools in the request are not offered to the model (the CLI cannot hand a tool call back to the caller): the reply
//   is text only, with stop_reason end_turn. The system prompt says so.
// - A conversation of several turns is written out as one prompt.
// - The reply is one text block: Claude Code's JSON answer has no stream of deltas, so the text arrives in one piece.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVENT } from './events.mjs';

/** Longer than this, the system prompt goes at the top of the prompt instead of on the command line. */
const MAX_SYSTEM_ARG = 100_000;
const NO_TOOLS = 'Tools are not available in this setup: answer in text only.';

/** Text of a system prompt given as a string or as Anthropic text blocks. */
function systemText(system) {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) return system.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).filter(Boolean).join('\n\n');
  return String(system);
}

/** One message's content as plain text: text blocks as they are, and a note for each other kind of block. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    switch (block?.type) {
      case 'text': return block.text ?? '';
      case 'tool_use': return `[called the tool ${block.name} with ${JSON.stringify(block.input ?? {})}]`;
      case 'tool_result': return `[tool result${block.is_error ? ', an error' : ''}] ${contentText(block.content)}`;
      case 'image': return '[an image, which this setup cannot show]';
      case 'thinking': case 'redacted_thinking': return '';
      default: return '';
    }
  }).filter(Boolean).join('\n');
}

/**
 * The prompt for one request: the last user message on its own, or the whole conversation written out.
 * @param {Array<{ role: string, content: any }>} messages
 */
export function promptFor(messages = []) {
  if (messages.length === 1 && messages[0].role === 'user') return contentText(messages[0].content);
  const turns = messages.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${contentText(m.content)}`);
  return `The conversation so far:\n\n${turns.join('\n\n')}\n\nReply as the Assistant to the last User message.`;
}

/**
 * The command-line arguments and the stdin text for one request.
 * @param {any} request
 */
export function invocationFor(request) {
  let system = [systemText(request.system), systemText(request.context)].filter(Boolean).join('\n\n');
  if (request.tools?.length) system = system ? `${system}\n\n${NO_TOOLS}` : NO_TOOLS;
  let prompt = promptFor(request.messages);
  const args = ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--strict-mcp-config'];
  if (system.length > MAX_SYSTEM_ARG) prompt = `<instructions>\n${system}\n</instructions>\n\n${prompt}`;
  else if (system) args.push('--system-prompt', system);
  if (request.model && request.model !== 'claude-code') args.push('--model', request.model);
  return { args, prompt };
}

/**
 * Claude Code's JSON answer as an Anthropic-shaped message. Throws on an answer that reports an error.
 * @param {string} stdout
 * @param {string} [askedModel]
 */
export function messageFrom(stdout, askedModel) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error(`claude-code: the answer was not JSON: ${stdout.slice(0, 200)}`);
  }
  if (data.is_error || (data.subtype && data.subtype !== 'success')) {
    throw new Error(`claude-code: ${data.result || data.error || data.subtype || 'the request failed'}`);
  }
  const usage = data.usage ?? {};
  return {
    model: Object.keys(data.modelUsage ?? {})[0] ?? askedModel,
    content: [{ type: 'text', text: String(data.result ?? '') }],
    stop_reason: data.stop_reason ?? 'end_turn',
    usage: {
      input_tokens: usage.input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? 0,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    },
    // What Claude Code reports it would cost at list price, and its session: for logs, not for billing.
    cost_usd: typeof data.total_cost_usd === 'number' ? data.total_cost_usd : undefined,
  };
}

/**
 * @param {{ command?: string, cwd?: string, env?: Record<string, string | undefined>, timeoutMs?: number,
 *           spawnImpl?: typeof spawn }} [options]
 */
export function createClaudeCodeProvider({ command, cwd, env = process.env, timeoutMs = 10 * 60_000, spawnImpl = spawn } = {}) {
  const bin = command || env.CLAUDE_CODE_COMMAND || 'claude';
  /** An empty folder of its own, made on first use, so no project's CLAUDE.md or settings are read. */
  let folder = cwd ?? null;
  const workdir = () => (folder ??= fs.mkdtempSync(path.join(os.tmpdir(), 'nooblyjs-claude-code-')));

  /** Runs the command once; resolves with its stdout. */
  function run(args, input, signal) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(bin, args, { cwd: workdir(), env: /** @type {any} */ (env), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        reject(err);
        return;
      }
      let out = '';
      let errText = '';
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => {
        child.kill('SIGTERM');
        finish(reject, signal?.reason ?? Object.assign(new Error('The request was aborted.'), { name: 'AbortError' }));
      };
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish(reject, new Error(`claude-code: no answer within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { errText += chunk; });
      child.on('error', (err) => {
        const missing = /** @type {any} */ (err).code === 'ENOENT';
        finish(reject, missing
          ? new Error(`claude-code: the command "${bin}" was not found. Install Claude Code, or set CLAUDE_CODE_COMMAND to where it is.`)
          : err);
      });
      child.on('close', (code) => {
        // An error answer still comes as JSON on stdout (with a non-zero exit): let messageFrom report it.
        if (out.trim()) finish(resolve, out);
        else finish(reject, new Error(`claude-code: "${bin}" exited with ${code}${errText.trim() ? `: ${errText.trim().slice(-300)}` : ''}`));
      });
      child.stdin.on('error', () => { /* the command ended before reading all of stdin: its exit says why */ });
      child.stdin.end(input);
    });
  }

  return {
    name: 'claude-code',
    command: bin,

    async *stream(request, { signal } = {}) {
      signal?.throwIfAborted();
      const { args, prompt } = invocationFor(request);
      const stdout = await run(args, prompt, signal);
      const message = messageFrom(stdout, request.model);
      yield { type: EVENT.MESSAGE_START, model: message.model, usage: { input_tokens: message.usage.input_tokens } };
      const text = message.content[0].text;
      if (text) yield { type: EVENT.TEXT_DELTA, text };
      yield { type: EVENT.MESSAGE, message };
    },
  };
}
