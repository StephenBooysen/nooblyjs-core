// Claude Code on this computer (providers/claude-code.mjs): what it runs, what it sends on stdin, how it reads the
// answer, and its refusals. Offline: a fake spawn plays the `claude` command. tests/app/aiservice/app-ai-claude-code.js
// runs the real command.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { complete, createProvider } from '../../../../src/aiservice/common/providers/index.mjs';
import { invocationFor, messageFrom, promptFor } from '../../../../src/aiservice/common/providers/claude-code.mjs';

/** A fake spawn: records each call and answers with `stdout` (and `code`), or fails with `error`. */
function fakeSpawn({ stdout = '', code = 0, stderr = '', error = null, hang = false } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = null;
    child.kill = (sig) => { child.killed = sig; setImmediate(() => child.emit('close', null)); };
    let input = '';
    child.stdin.on('data', (c) => { input += c; });
    child.stdin.on('finish', () => {
      calls.push({ command, args, options, input });
      if (hang) return;
      setImmediate(() => {
        if (error) return child.emit('error', error);
        child.stdout.end(stdout);
        child.stderr.end(stderr);
        setImmediate(() => child.emit('close', code));
      });
    });
    return child;
  };
  return { spawnImpl, calls };
}

const ANSWER = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: 'Hello from Claude Code', stop_reason: 'end_turn',
  usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 },
  modelUsage: { 'claude-sonnet-5-5': { inputTokens: 12, outputTokens: 5 } }, total_cost_usd: 0.0001,
});

test('createProvider("claude-code") runs claude in print mode with no tools, and returns its answer as a message', async () => {
  const fake = fakeSpawn({ stdout: ANSWER });
  const provider = createProvider('claude-code', { env: {}, spawnImpl: fake.spawnImpl, cwd: '/tmp' });
  assert.equal(provider.name, 'claude-code');
  const texts = [];
  const reply = await complete(provider, { model: 'claude-sonnet-5-5', system: 'Be brief.', messages: [{ role: 'user', content: 'Say hello' }] }, { onText: (t) => texts.push(t) });

  assert.equal(fake.calls.length, 1);
  const [call] = fake.calls;
  assert.equal(call.command, 'claude');
  assert.deepEqual(call.args, ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', '--strict-mcp-config', '--system-prompt', 'Be brief.', '--model', 'claude-sonnet-5-5']);
  assert.equal(call.input, 'Say hello', 'the prompt goes in on stdin, never on the command line');
  assert.equal(call.options.cwd, '/tmp');

  assert.equal(reply.text, 'Hello from Claude Code');
  assert.deepEqual(texts, ['Hello from Claude Code']);
  assert.equal(reply.stopReason, 'end_turn');
  assert.equal(reply.model, 'claude-sonnet-5-5');
  assert.deepEqual(reply.toolCalls, []);
  assert.equal(reply.usage.input_tokens, 12);
  assert.equal(reply.usage.output_tokens, 5);
});

test('the command is $CLAUDE_CODE_COMMAND when set; by default it runs in an empty folder of its own', async () => {
  const fake = fakeSpawn({ stdout: ANSWER });
  const provider = createProvider('claude-code', { env: { CLAUDE_CODE_COMMAND: '/opt/claude/bin/claude' }, spawnImpl: fake.spawnImpl });
  await complete(provider, { messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(fake.calls[0].command, '/opt/claude/bin/claude');
  assert.match(fake.calls[0].options.cwd, /nooblyjs-claude-code-/);
  assert.equal(fake.calls[0].args.includes('--model'), false, 'no model asked for: Claude Code uses its own');
});

test('a conversation is written out as one prompt; tools are not offered, and the system prompt says so', () => {
  const { args, prompt } = invocationFor({
    system: [{ type: 'text', text: 'Persona.' }], context: 'Memory.',
    tools: [{ name: 'Read', description: 'Reads a file', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'Read a.txt' },
      { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a.txt' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hello' }] },
    ],
  });
  assert.equal(args[args.indexOf('--system-prompt') + 1], 'Persona.\n\nMemory.\n\nTools are not available in this setup: answer in text only.');
  assert.match(prompt, /^The conversation so far:/);
  assert.match(prompt, /User: Read a\.txt/);
  assert.match(prompt, /Assistant: Reading\.\n\[called the tool Read with \{"path":"a\.txt"\}\]/);
  assert.match(prompt, /User: \[tool result\] hello/);
  assert.equal(promptFor([{ role: 'user', content: [{ type: 'text', text: 'Only me' }] }]), 'Only me');
});

test('a very long system prompt goes at the top of the prompt instead of on the command line', () => {
  const long = 'x'.repeat(100_001);
  const { args, prompt } = invocationFor({ system: long, messages: [{ role: 'user', content: 'Go' }] });
  assert.equal(args.includes('--system-prompt'), false);
  assert.ok(prompt.startsWith(`<instructions>\n${long}\n</instructions>\n\nGo`));
});

test('an error answer, an answer that is not JSON, a failed command and a missing command are each reported', async () => {
  assert.throws(() => messageFrom(JSON.stringify({ is_error: true, subtype: 'error_during_execution', result: 'Not signed in' })), /claude-code: Not signed in/);
  assert.throws(() => messageFrom('Please log in'), /not JSON/);

  const failed = fakeSpawn({ stdout: '', code: 1, stderr: 'boom' });
  await assert.rejects(complete(createProvider('claude-code', { env: {}, spawnImpl: failed.spawnImpl }), { messages: [{ role: 'user', content: 'x' }] }, { maxRetries: 0 }), /exited with 1: boom/);

  const missing = fakeSpawn({ error: Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }) });
  await assert.rejects(complete(createProvider('claude-code', { env: {}, spawnImpl: missing.spawnImpl }), { messages: [{ role: 'user', content: 'x' }] }, { maxRetries: 0 }), /was not found\. Install Claude Code/);
});

test('an aborted request stops the command; one with no answer in time is stopped too', async () => {
  const hung = fakeSpawn({ hang: true });
  const controller = new AbortController();
  const pending = complete(createProvider('claude-code', { env: {}, spawnImpl: hung.spawnImpl }), { messages: [{ role: 'user', content: 'x' }] }, { signal: controller.signal, maxRetries: 0 });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending);

  const slow = fakeSpawn({ hang: true });
  await assert.rejects(complete(createProvider('claude-code', { env: {}, spawnImpl: slow.spawnImpl, timeoutMs: 30 }), { messages: [{ role: 'user', content: 'x' }] }, { maxRetries: 0 }), /no answer within/);
});

test('Claude Code is refused when NODE_ENV=production', () => {
  assert.throws(() => createProvider('claude-code', { env: { NODE_ENV: 'production' } }), /development only/);
});
