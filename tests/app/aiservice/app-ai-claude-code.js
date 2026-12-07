/**
 * @fileoverview Light App - Claude Code on this computer, through the AI service.
 *
 * Demonstrates and checks the 'claude-code' provider: the AI service runs the installed `claude` command in print mode
 * (`claude -p --output-format json`, with every built-in tool turned off) and returns its answer. No API key: Claude
 * Code signs in the way it is set up on this computer. Development only (refused when NODE_ENV=production).
 *
 * Run it from the repository root:
 *   node tests/app/aiservice/app-ai-claude-code.js            ask, check the answer, print it, exit 0 (or 1)
 *   node tests/app/aiservice/app-ai-claude-code.js --serve    then keep the app up, with the AI service's pages
 *
 * Settings (all optional): CLAUDE_CODE_COMMAND (where `claude` is, default `claude` on the PATH),
 * CLAUDE_CODE_MODEL (default claude-haiku-4-5, the cheapest), PORT (with --serve, default 3001).
 * It makes one real model call on the Claude account that `claude` is signed in with.
 *
 * @author NooblyJS Team
 * @since 2.0.0
 */

'use strict';

const express = require('express');
const helmet = require('helmet');
const EventEmitter = require('events');
const assert = require('node:assert/strict');
const path = require('node:path');
const serviceRegistry = require('../../../index');

const serve = process.argv.includes('--serve');
const model = process.env.CLAUDE_CODE_MODEL || 'claude-haiku-4-5';

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json());

// No login or API key: a light app for one computer.
const options = {
  logDir: path.join(__dirname, './.application/', 'logs'),
  dataDir: path.join(__dirname, './.application/', 'data'),
  'express-app': app,
  security: {
    apiKeyAuth: { requireApiKey: false, apiKeys: [] },
    servicesAuth: { requireLogin: false }
  }
};

const eventEmitter = new EventEmitter();
serviceRegistry.initialize(app, eventEmitter, options);

// The AI service on Claude Code: the provider type is 'claude-code'; `command` and `timeoutMs` are optional.
const aiservice = serviceRegistry.aiservice('claude-code', {
  model,
  command: process.env.CLAUDE_CODE_COMMAND || undefined,
  timeoutMs: 5 * 60_000
});

// Usage is reported on the event emitter, as for every provider.
let reported = null;
eventEmitter.on('ai:usage', (usage) => { reported = usage; });

async function check() {
  const started = Date.now();
  console.log(`Asking Claude Code (${aiservice.providerId_}, model ${model})...`);

  // 1. A plain prompt: the answer comes back as { content, usage, model, provider }.
  const reply = await aiservice.prompt('Reply with exactly the word: pong', {
    system: 'You are a test fixture. Follow the instruction exactly, with no other words.',
    maxTokens: 50
  });
  console.log(`  answer: ${JSON.stringify(reply.content)}`);
  console.log(`  model:  ${reply.model}`);
  console.log(`  usage:  ${JSON.stringify(reply.usage)}`);

  assert.equal(typeof reply.content, 'string', 'the answer is text');
  assert.match(reply.content.trim(), /^pong\.?$/i, 'Claude Code answered the prompt');
  assert.ok(reply.usage, 'the answer says what it used');
  assert.ok(reported, 'the AI service reported the usage on the event emitter');

  // 2. A conversation through complete(): earlier turns are passed on, so it can answer from them.
  const second = await aiservice.complete({
    model,
    system: 'Answer in one word.',
    maxTokens: 50,
    messages: [
      { role: 'user', content: 'Remember this colour: teal.' },
      { role: 'assistant', content: 'Noted.' },
      { role: 'user', content: 'Which colour did I ask you to remember?' }
    ]
  });
  const secondText = second.text ?? second.content ?? '';
  console.log(`  conversation answer: ${JSON.stringify(secondText)}`);
  assert.match(String(secondText), /teal/i, 'the earlier turns reached Claude Code');

  console.log(`OK: Claude Code answered through the AI service in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
}

check()
  .then(() => {
    //if (!serve) process.exit(0);
    const port = Number(process.env.PORT) || 3001;
    app.listen(port, () => console.log(`Serving on http://localhost:${port}/services (Ctrl+C to stop).`));
  })
  .catch((err) => {
    console.error(`FAILED: ${err.message}`);
    process.exit(1);
  });
