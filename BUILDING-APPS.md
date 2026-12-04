---
type: Guide
title: Building Apps on NooblyJS Core
description: How to build an application that uses every service in the NooblyJS Core infrastructure, from project setup and wiring through security, testing and deployment.
tags:
  - guide
  - nooblyjs-core
  - services
  - getting-started
---

# Building Apps on NooblyJS Core

This guide shows how to build one application that uses **all** of the services in NooblyJS Core: logging, caching, data, files, queues, background work, workflows, scheduling, search, knowledge (RAG), AI, authentication and settings, plus fetching, notifying, measuring, telemetry, feature flags, the UI shell, MCP and OpenAPI.

It is a companion to the reference docs:

- [Concise usage guide](.claude/steering/Usage%20Guide%20Concise.md): one-line examples for each service.
- [Usage guide](.claude/steering/Usage%20Guide.md): full reference.
- [Application architecture](.claude/steering/Application%20Architecture.md): how the core is organised.
- [Feature specs](.claude/steering/features/): one file per capability.

Method names below come from the provider classes in `src/*/providers/`. Where an option is provider-specific, check the service's `src/{service}/index.js`.

## 1. What you are building

A NooblyJS app is an Express application that creates the **ServiceRegistry** (the singleton exported from `index.js`), asks it for the services it needs, and mounts its own routes and pages next to the built-in dashboards under `/services/{service}/`.

```mermaid
flowchart LR
  Browser -->|session cookie| Express
  ApiClient[API client / MCP agent] -->|API key or token| Express
  subgraph App["Your app (Express)"]
    Express --> Routes["Your routes<br/>src/routes/"]
    Express --> Pages["Your pages<br/>src/views/"]
    Routes --> Services
    Pages --> Services
  end
  Express --> Dashboards["Built-in dashboards<br/>/services/{name}/"]
  Express --> Api["Built-in REST APIs<br/>/services/{name}/api/"]
  Services["ServiceRegistry<br/>getService / factories"] --> Core["Core services<br/>logging, caching, dataservice, filing, queueing, working, workflow, scheduling, searching, knowledge, aiservice, authservice, settings, fetching, notifying, measuring"]
```

The core rules:

1. **Initialise once.** `serviceRegistry.initialize(app, eventEmitter, options)` must run before any service is requested. A second call is a no-op.
2. **Ask for services through the registry.** Each service has a factory such as `logger()`, `cache()`, `dataService()`, `queue()`, `filing()`. The registry caches one instance per service, provider and `instanceName`.
3. **Choose providers per environment.** Start with `memory` or `file` in development and switch to `redis`, `mongodb`, `s3` and so on in production. Application code does not change.
4. **Every `/services/*/api` route is permissioned.** The built-in routes are declared; your own routes need your own checks (see section 3).

## 2. Project layout

A single app that uses everything looks like this. The folders under `src/` are the ones the `appservice` loader discovers (section 9).

```text
my-app/
├── app.js                 # Composition root: registry setup and wiring
├── package.json           # depends on nooblyjs-core
├── .env                   # secrets and environment (never committed)
├── activities/            # background scripts run by the working service
│   ├── resize-image.js
│   ├── validate-order.js
│   └── charge-order.js
├── docs/                  # Markdown knowledge base synced into knowledge
├── src/
│   ├── data/              # data containers and seed records
│   ├── routes/            # your Express routes (a .js file per group)
│   ├── services/          # your domain logic that uses the core services
│   ├── views/             # your pages (index.html or a views module)
│   └── activities/        # optional: activities mounted by appservice
└── test/                  # Jest or node:test suites
```

Install the framework:

```bash
npm install nooblyjs-core express
# or start from a template
npx nooblyjs create my-app --template dashboard   # or: api | ai
```

Environment variables (see `.env.example` for the full list):

| Variable | Purpose |
|----------|---------|
| `NODE_ENV` | `production` turns on strict checks (session secret, API keys, strict route declarations) |
| `PORT` | HTTP port (default 11000 in the reference app) |
| `SESSION_SECRET` | Signs sessions. Required in production |
| `NOOBLYJS_API_KEYS` or `API_KEYS` | Comma-separated API keys. Required in production |
| `SETTINGS_SECRET` | Master secret for encrypted settings (falls back to `SESSION_SECRET`) |
| `TRUST_PROXY` | Set behind a TLS-terminating proxy so secure cookies work |
| `REDIS_URL` / `SESSION_REDIS_URL` | Shared session store and cluster state |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | AI providers |
| `FILING_BASE_DIR` | Where uploads are stored (keep it outside the source tree) |
| `CORS_ORIGINS`, `CSP_MODE`, `BODY_LIMIT` | Browser and request hardening |
| `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT` | Tracing and metrics |

## 3. Bootstrapping the registry

`app.js` is the composition root. It does four things in order: configure Express, initialise the registry, create every service, and mount your routes.

```javascript
// app.js
'use strict';

const path = require('node:path');
const express = require('express');
const session = require('express-session');
const { EventEmitter } = require('node:events');
const registry = require('nooblyjs-core');

const isProduction = process.env.NODE_ENV === 'production';
const apiKeys = (process.env.NOOBLYJS_API_KEYS || process.env.API_KEYS || '')
  .split(',').map((k) => k.trim()).filter(Boolean);

if (isProduction && (!process.env.SESSION_SECRET || apiKeys.length === 0)) {
  console.error('Set SESSION_SECRET and API_KEYS before starting in production.');
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-only-insecure-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'strict', secure: isProduction },
}));

// Health endpoints stay open for load balancers.
app.get('/health', (req, res) => res.json({ status: 'ok' }));

const eventEmitter = new EventEmitter();

registry.initialize(app, eventEmitter, {
  logDir: path.join(__dirname, '.application', 'logs'),
  dataDir: path.join(__dirname, '.application', 'data'),
  apiKeys,
  requireApiKey: apiKeys.length > 0,
  excludePaths: ['/health', '/services/*/status'],
  security: {
    servicesAuth: { requireLogin: true },   // /services/* needs an admin session
  },
  telemetry: {
    enabled: process.env.OTEL_ENABLED === 'true',
    serviceName: 'my-app',
  },
  mcp: { enabled: true, allowWrite: false },  // POST /services/mcp
});
```

The `security` option has two parts:

- `apiKeyAuth` (or the legacy top-level `apiKeys`, `requireApiKey`, `excludePaths`) protects the API.
- `servicesAuth.requireLogin` (default `true`) requires an authenticated `admin` session for the dashboards under `/services/*`.

Set `security.strictAuth` to `true` (it defaults on when `NODE_ENV=production`) so that an undeclared `/services/*/api` route stops start-up. `app.js` must then call `registry.verifyRouteDeclarations()` after the services are created.

### Create the services

Create every service in one place, so dependency order is obvious. Give providers options from the environment.

```javascript
// Level 0-1: foundations
const logger    = registry.logger(process.env.LOG_PROVIDER || 'file');
const cache     = registry.cache(process.env.CACHE_PROVIDER || 'memory');
const queue     = registry.queue(process.env.QUEUE_PROVIDER || 'memory');
const settings  = registry.settings('encrypted');   // AES-256-GCM file store
const fetching  = registry.fetching('node');
const notifying = registry.notifying('default');
const measuring = registry.measuring('default');

// Level 2: data and background work
const dataService = registry.dataService(process.env.DATA_PROVIDER || 'file');
const working     = registry.working('default', { activitiesFolder: path.join(__dirname, 'activities') });

// Level 3: files, scheduling, search, workflows
const filing     = registry.filing('local', { baseDir: process.env.FILING_BASE_DIR || path.join(__dirname, '.application', 'files') });
const scheduling = registry.scheduling('memory');
const searching  = registry.searching('memory');
const workflow   = registry.workflow('memory');

// Level 4: identity and AI
const authservice = registry.authservice('file');
const aiservice = process.env.ANTHROPIC_API_KEY
  ? registry.aiservice('anthropic', { apiKey: process.env.ANTHROPIC_API_KEY, model: 'claude-sonnet-5-5' })
  : registry.aiservice('mock', {});

// Level 5: knowledge (ask your documents)
const knowledge = registry.knowledge('default', {
  dependencies: { filing, aiservice },
  watch: true,
  restore: true,
});

registry.verifyRouteDeclarations();   // fails start-up on undeclared API routes in production
```

Two rules keep this manageable:

- **Dependencies are injected.** `ServiceRegistry` builds the dependency graph (`initializeServiceDependencies()` in `index.js`). A service you create is given its dependencies from the default providers. To use Redis for every dependent service, call `registry.setDefaultProvider('queueing', 'redis', { url: process.env.REDIS_URL })` **before** creating anything that depends on queueing. Resolved dependencies are cached.
- **Named instances.** Use `instanceName` when one provider needs two configurations, for example a cache for sessions and one for data:

```javascript
const sessionCache = registry.cache('memory', { instanceName: 'sessions' });
const dataCache    = registry.cache('memory', { instanceName: 'data' });
```

## 4. Service recipes

Each recipe shows the service in an app. Together they cover every core service.

### 4.1 Logging

Use the injected logger with structured metadata. Never log secrets or personal data.

```javascript
logger.info('Order placed', { orderId: 123, total: 40 });
logger.warn('Slow response', { route: '/orders', ms: 850 });
logger.error('Payment failed', { orderId: 123, error: err.message });
logger.debug('Cache state', { hits: 4 });
```

Pass `logger` to your own modules, or read it from `app.get('logger')`. Every core service logs through the same logger, so one file or one API receives the whole app's output.

### 4.2 Caching

The cache-aside pattern: read the cache, fall back to the source, then store the result.

```javascript
async function getProduct(id) {
  const key = `product:${id}`;
  const hit = await cache.get(key);
  if (hit) return hit;

  const product = await dataService.getByUuid('products', id);
  if (product) await cache.put(key, product);
  return product;
}

await cache.delete(`product:${id}`);   // invalidate on update
const stats = cache.getAnalytics();     // hit rates for the dashboard
```

### 4.3 Data (DataService)

Containers hold JSON records. Use one container per entity type.

```javascript
await dataService.createContainer('orders');

const uuid   = await dataService.add('orders', { customer: 'Ada', total: 40, status: 'new' });
const order  = await dataService.getByUuid('orders', uuid);   // null when not found
await dataService.update('orders', uuid, { status: 'paid' });
await dataService.remove('orders', uuid);

const all    = await dataService.listAll('orders');
const hits   = await dataService.find('orders', 'Ada');       // text search
const count  = await dataService.count('orders');
```

Providers: `memory`, `file`, `mongodb`, `documentdb`, `simpledb`, `api`. Keep business rules in `src/services/`, not in route handlers.

### 4.4 Files (Filing)

Uploads, documents and generated reports go through filing. Paths are validated and kept inside `baseDir`.

```javascript
await filing.create('reports/2026-12.txt', 'Monthly summary');
const text    = await filing.read('reports/2026-12.txt', 'utf8');
await filing.update('reports/2026-12.txt', 'Revised summary');
const entries = await filing.list('reports');
await filing.delete('reports/2026-12.txt');
```

Providers: `local` (default), `ftp`, `s3`, `git`, `gcp`, `api`, `sync`. Uploads through the built-in dashboard use `maxFileSize` and `allowedTypes`. Keep `baseDir` out of the source tree.

### 4.5 Queueing

Queues carry work between requests and workers. Queues are not consumed by a callback: read them in a worker loop.

```javascript
// Producer, in a route handler
await queue.enqueue('emails', { to: 'ada@example.com', template: 'receipt' });

// Consumer, in a worker process or interval
setInterval(async () => {
  const job = await queue.dequeue('emails');
  if (job) await sendReceipt(job);
}, 1000);

const depth = await queue.size('emails');
const names = await queue.listQueues();
```

Providers: `memory`, `redis`, `rabbitmq`, `activemq`, `aws`, `azure`, `gcp`, `api`. Other services use queueing internally, for example the webhook outbox and workflow runs.

### 4.6 Background work (Working)

Working runs a script from the `activities/` folder in a worker and calls back when it finishes. Use it for anything slow: image resizing, PDF generation, imports.

```javascript
// activities/resize-image.js (the script receives the data it is started with)
module.exports = async function run(data) {
  // ... do the work ...
  return { file: data.file, width: 512 };
};

// Route or service code
working.start('resize-image.js', { file: 'a.png' }, (status, data) => {
  logger.info('Resize finished', { status, data });
});

const status = await working.getStatus();   // workers, queue and running tasks
```

Working's dashboard lists jobs and their status. The `api` provider (for work that runs in another process) adds `submitJob`, `getJobStatus`, `cancelJob` and `retryJob`.

### 4.7 Workflows

A workflow is an ordered list of activity scripts. Each step receives the original input plus the output of earlier steps.

```javascript
await workflow.defineWorkflow('order-flow', ['validate-order.js', 'charge-order.js', 'notify.js'], {
  description: 'Takes an order from placement to receipt',
});

await workflow.runWorkflow('order-flow', { orderId: 123 }, (status) => {
  logger.info('Workflow status', { status });
});
```

Workflows are identified by name. The memory provider keeps definitions, runs and schedules in memory. Persist them by listening for `workflow:state:changed` and saving `workflow.exportState()`, then restore with `importState(snapshot)` on start-up. Use the workflow manager UI under `/services/workflow/` to inspect runs and to schedule them.

### 4.8 Scheduling

Scheduling runs a task on a cron expression or on an interval. Use it for recurring work such as cleanup, reports and sync.

```javascript
// Run an activity every night at 02:00
await scheduling.startCron({ scriptPath: 'nightly-cleanup.js' }, '0 2 * * *', 'nightly-cleanup');

await scheduling.pause('nightly-cleanup');
await scheduling.resume('nightly-cleanup');
const runs  = await scheduling.listRuns({ limit: 20 });
const stats = await scheduling.getStats();
```

Paused cron minutes are not replayed on resume. The schedule manager UI lives under `/services/scheduling/`.

### 4.9 Search

Searching indexes documents by key and answers keyword queries. The `vector` provider adds meaning-based search.

```javascript
await searching.add('doc-install', { title: 'Install guide', content: 'Run npm install' });   // resolves false if the key exists
const results = await searching.search('install');

// Semantic and hybrid search, in a named instance
const meaning = registry.searching('vector', { instanceName: 'meaning' });
const hits = await meaning.search('how do I set things up', { containerName: 'docs', mode: 'hybrid' });
```

Providers: `memory` (default), `vector` (semantic), `solr`, `api`. Limit bulk requests with `SEARCH_MAX_BULK_DOCUMENTS`.

### 4.10 Knowledge (ask your documents)

Knowledge syncs a folder of Markdown, text, HTML and PDF files from filing into a vector index, then answers questions with numbered citations.

```javascript
await knowledge.sync({ directory: 'docs' });            // only changed files are re-indexed

const { text, citations, confidence } = await knowledge.ask('How do I rotate the settings secret?');

// Stream the answer to a browser over server-sent events: askStream writes to the response
await knowledge.askStream(res, 'How do I rotate the settings secret?');

// Measure retrieval and citation quality against YAML cases
const report = await knowledge.evaluate(yamlCases, { k: 5, answers: true });
```

State and ratings are saved beside the sources in `.knowledge-state.json` and `.knowledge-feedback.json`. `restore: true` reloads them on start-up, and `watch: true` re-syncs when filing changes. Routes pass the caller's roles to `knowledge.access(path)` so that people only see the documents they may open.

### 4.11 AI

One interface covers every model provider.

```javascript
const reply = await aiservice.complete({
  messages: [{ role: 'user', content: 'Summarise this order in one sentence: ...' }],
  maxTokens: 300,
});

for await (const event of aiservice.stream({ messages })) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
}
```

Providers: `anthropic`, `openai`, `openai-compatible`, `bedrock`, `vertex`, `azure`, `mock` (for tests and offline development), and the older `claude`, `ollama`, `gemini` and `tensorflow`. Anthropic has no embeddings endpoint: pair it with an embedding provider for search. Default to the current Claude models (`claude-sonnet-5-5`, `claude-opus-5-5`, `claude-haiku-5-5`).

### 4.12 Authentication (AuthService)

AuthService handles users, sessions, personal access tokens and roles. The built-in roles are `admin`, `editor` and `user`.

```javascript
const user = await authservice.createUser({
  email: 'ada@example.com',
  fullName: 'Ada Lovelace',
  password: 'use-a-long-random-password',
  role: 'user',
});

const signedIn = await authservice.authenticateUser('ada@example.com', 'use-a-long-random-password');
const session  = await authservice.validateSession(sessionToken);
await authservice.logout(sessionToken);

// Personal access tokens for scripts and integrations: the raw token is shown once
const created = await authservice.createApiToken('ada@example.com', 'ci-token');
const owner   = await authservice.validateApiToken(created.token);   // throws when invalid or expired

// Narrow a token to some permissions (it cannot exceed its owner's)
const readOnly = await authservice.createApiToken('ada@example.com', 'reporting', { scopes: ['dataservice:read'] });
```

Protect **your own** routes with the token or session. Built-in `/services/*/api` routes check permissions for you; your routes must do it themselves:

```javascript
const requireToken = async (req, res, next) => {
  const raw = req.headers.authorization?.replace('Bearer ', '');
  if (!raw) return res.status(401).json({ error: 'Sign in required' });
  try {
    req.user = await authservice.validateApiToken(raw);
    next();
  } catch (_err) {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
};

// Role check on top of the token check. Confirm the owner's role field in
// src/authservice before relying on req.user.role.
const requireRole = (role) => (req, res, next) =>
  req.user?.role === role ? next() : res.status(403).json({ error: 'Forbidden' });

app.get('/api/orders', requireToken, async (req, res) => {
  res.json(await dataService.listAll('orders'));
});
app.delete('/api/orders/:id', requireToken, requireRole('admin'), async (req, res) => {
  await dataService.remove('orders', req.params.id);
  res.status(204).end();
});
```

Providers: `memory`, `file`, `passport`, `google`, `azure`, `secure-email`, `api`. Use `passport` or `google` for single sign-on. Set `SSO_SECRET` and the `GOOGLE_CLIENT_*` or `AZURE_AD_*` variables. Send users back to the page they came from with `safeReturnUrl()` and `postLoginRedirect()` in `src/authservice/modules/redirect.js`, which accept same-origin paths only.

Permissions have the form `service:action` (for example `filing:write` or `knowledge:*`). Sessions get the permissions of their roles. API keys get their declared scopes. Check the current grants in `src/authservice/modules/permissions.js` before you rely on one.

### 4.13 Settings and feature flags

Settings is an encrypted key-value store grouped into named groups. Feature flags are stored in the `flags` group of the same store.

```javascript
await settings.createGroup('branding', 'Look and feel');
await settings.set('siteName', 'Orders Desk', 'branding');
const name = await settings.get('siteName', 'branding');

// Feature flags: evaluate with a context such as the user or a percentage rollout
await settings.flags.set('new-checkout', { enabled: true, rollout: 25 });
if (await settings.flags.isEnabled('new-checkout', { userId: req.user.id })) {
  // new behaviour
}
const variant = await settings.flags.variant('checkout-copy', { userId: req.user.id });
```

Feature flag evaluation is available to every signed-in role through the `flags:evaluate` permission. Settings has an embeddable editor: `/services/settings/scripts/js/index.js` exposes `new SettingsUIManager({ containerId }).initialize()`.

### 4.14 Fetching

Fetching makes outbound HTTP calls with timeouts, retries and analytics. Use it instead of raw `fetch` so every call is logged and measured. It blocks private addresses (SSRF guard).

```javascript
const response = await fetching.fetch('https://api.example.com/rates', { method: 'GET' });
```

Providers: `node` (default), `axios`. The SSRF guard in `src/fetching/modules/ssrfGuard.js` refuses requests to private and loopback addresses, so use an allow-listed public host for outbound calls.

### 4.15 Notifying and webhooks

Notifying is a publish/subscribe bus for internal events, and it can send outbound webhooks with signed payloads, retries and a delivery log.

```javascript
await notifying.createTopic('orders');
await notifying.subscribe('orders', (message) => logger.info('Order event', message));
await notifying.notify('orders', { type: 'order.paid', orderId: 123 });

// Outbound webhooks (HMAC-signed, retried through the reliable queue)
await notifying.subscribeWebhook({
  url: 'https://partner.example.com/hooks/orders',
  events: ['order.paid'],
});
await notifying.webhooks.publish('order.paid', { orderId: 123 });
const deliveries = notifying.webhookDeliveries(50);
```

Providers: `default` (in-memory bus) and `api`. Webhook targets must be HTTPS and public addresses. Verify signatures on the receiving side with `src/shared/utils/webhookSignature.js`.

### 4.16 Measuring

Measuring records counters and series for dashboards and alerts.

```javascript
measuring.add('orders.created', 1);
measuring.add('orders.value', 40);

const total   = measuring.total('orders.value', startDate, endDate);
const average = measuring.average('orders.value', startDate, endDate);
const daily   = measuring.series('orders.created', startDate, endDate);   // daily or hourly points; see src/measuring/provider/measuring.js
const names   = measuring.metricNames();
```

Use names with a dot-separated namespace (`area.metric`). The dashboard is at `/services/measuring/`.

### 4.17 Telemetry (OpenTelemetry)

Telemetry is off unless enabled. When it is on, every service call becomes a span, logs carry request and trace IDs, and metrics export on an interval.

```javascript
registry.initialize(app, eventEmitter, {
  telemetry: {
    enabled: true,
    serviceName: 'my-app',
    exporter: 'otlp',
    endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    metrics: true,
    sampleRatio: 0.2,
  },
});
```

The OpenTelemetry SDK packages are optional peers. Install them where you deploy. The sample in `examples/otel/` shows a complete setup.

### 4.18 The MCP endpoint

With `mcp.enabled`, the app exposes `POST /services/mcp`, a JSON-RPC endpoint over Streamable HTTP. Each tool checks the permission of the REST route it wraps, so an agent sees only what its token may do. Writes need `mcp.allowWrite` and the admin wildcard.

```bash
# Connect Claude Code to the app
claude mcp add my-app -- npx nooblyjs mcp --url http://localhost:9000   # set NOOBLYJS_TOKEN or NOOBLYJS_API_KEY
```

### 4.19 OpenAPI and generated clients

Every service's routes are documented in `routes/swagger/docs.json`. The merged document is served at `/services/api/openapi.json` (and `.yaml`), rendered at `/services/api/docs`. Generate a typed client for your front end:

```bash
npx nooblyjs openapi --client ts --out src/api-client.ts
```

Document your own routes the same way. An OpenAPI file for the app's routes keeps front-end and agent code in step with the server.

### 4.20 Health checks and operations

```bash
npx nooblyjs doctor    # checks env, npm audit, Redis, MongoDB and S3 reachability; exits 1 on failure
```

The app's `/health` route (section 3) is for load balancers. Built-in probes live under `/health/live`, `/health/ready`, `/health/startup` and `/health/detailed`, which require a session. Shut down with `registry.shutdown()` so queues, schedulers and analytics flush cleanly.

## 5. Putting it together: a complete order desk

This example uses the services above in one flow. It is a skeleton: add validation, error handling and tests for your own rules.

```javascript
// src/routes/orders.js  (mounted by app.js)
const express = require('express');
const { ClientError } = require('nooblyjs-core/src/shared/utils/httpErrors');

module.exports = function ordersRoutes({ app, dataService, queue, cache, measuring, workflow, logger, authservice }) {
  const router = express.Router();

  // Create an order: store it, queue the receipt, measure it, and run the order workflow.
  router.post('/api/orders', requireToken(authservice), async (req, res, next) => {
    try {
      const { customer, total } = req.body;
      if (!customer || typeof total !== 'number') throw new ClientError(400, 'customer and total are required');

      const id = await dataService.add('orders', { customer, total, status: 'new', createdBy: req.user.email });
      await queue.enqueue('emails', { to: customer, template: 'order-received', orderId: id });
      measuring.add('orders.created', 1);
      measuring.add('orders.value', total);

      workflow.runWorkflow('order-flow', { orderId: id }, (status) => logger.info('Order flow', { id, status }));
      res.status(202).json({ id });
    } catch (err) {
      next(err);   // the app's error handler sends ClientError messages and hides server faults
    }
  });

  // Cached read path
  router.get('/api/orders/:id', requireToken(authservice), async (req, res, next) => {
    try {
      const key = `order:${req.params.id}`;
      const order = (await cache.get(key)) || (await dataService.getByUuid('orders', req.params.id));
      if (!order) throw new ClientError(404, 'Order not found');
      await cache.put(key, order);
      res.json(order);
    } catch (err) {
      next(err);
    }
  });

  return router;
};

function requireToken(authservice) {
  return async (req, res, next) => {
    try {
      req.user = await authservice.validateApiToken(req.headers.authorization?.replace('Bearer ', ''));
      next();
    } catch (_err) {
      res.status(401).json({ error: 'Invalid or expired token' });
    }
  };
}
```

How the pieces connect:

```mermaid
sequenceDiagram
  participant C as Client
  participant R as Route (orders)
  participant A as AuthService
  participant D as DataService
  participant Q as Queueing
  participant M as Measuring
  participant W as Workflow
  participant K as Cache
  C->>R: POST /api/orders (Bearer token)
  R->>A: validateApiToken
  A-->>R: user
  R->>D: add('orders', record)
  R->>Q: enqueue('emails', receipt)
  R->>M: add('orders.created')
  R->>W: runWorkflow('order-flow') (async)
  R-->>C: 202 { id }
  C->>R: GET /api/orders/:id
  R->>K: get(order:id)
  alt cache miss
    R->>D: getByUuid
    R->>K: put
  end
  R-->>C: 200 order
```

Wire the route in `app.js`:

```javascript
const ordersRoutes = require('./src/routes/orders');
app.use(ordersRoutes({ app, dataService, queue, cache, measuring, workflow, logger, authservice }));
```

## 6. Knowledge, search and AI together

For an app that answers questions from its own documents:

1. Put Markdown files in `docs/` and set `FILING_BASE_DIR` so filing can read them.
2. Create `knowledge` with `watch: true` (section 3). It re-syncs when files change.
3. Expose `knowledge.ask` on a route that requires a session or token, and pass the caller's roles to `knowledge.access(path)` so restricted files stay hidden.
4. Keep the answer and its citations together for the user. Record good and bad feedback through the knowledge service so `evaluate` can track quality over time.

Use `searching` for exact and keyword lookup, and `knowledge` when a person asks a question in plain language.

## 7. Shell and UI

Two ways to give the app a face:

- **Dashboards.** Every service has a dashboard at `/services/{service}/`. These are for operators and are available as soon as the registry is initialised.
- **Your own pages.** Put your pages in `src/views/` (or serve `index.html` from there). Each page loads the NooblyJS design system, then `/services/css/styles.css` and `/services/css/core.css`, and uses Bootstrap classes. Colours come from the design tokens (`var(--accent)`, `var(--ink)`, `var(--muted)`, `var(--border)`), not hex values.

For a multi-app host, the UI kit in `public/ui/` provides the shell: a rail, a sidebar and a frame page that hosted apps are drawn into.

```javascript
const { createShell, UI_DIR } = require('nooblyjs-core/src/shell');
const shell = createShell({
  express,
  auth: requireSessionPage,                         // req.person or redirect
  can: async (role, permission) => permissionAllowed(role, permission),
  log: logger,
});
app.use('/ui', express.static(UI_DIR, { index: false, redirect: false }));
app.use(shell.router);
```

Rules for pages:

- Use no `style=""` attributes and no `<style>` blocks. The Content Security Policy blocks inline styles. Put styles in a stylesheet, use classes, and set dynamic values with `element.style` in a script.
- Put scripts in files. Clicks use `data-onclick="globalFunction"` with JSON `data-onclick-args`.
- Do not read or write the `authToken` key in `localStorage`. Browser pages authenticate with the session cookie.
- Apps must work at phone width.

## 8. Security checklist

Work through this before you deploy:

- [ ] `NODE_ENV=production`, `SESSION_SECRET` and API keys set from the environment, never committed.
- [ ] `security.servicesAuth.requireLogin` left on, so `/services/*` needs an admin session.
- [ ] `registry.verifyRouteDeclarations()` called in production, so undeclared `/services/*/api` routes stop start-up.
- [ ] Every one of your own API routes checks a token or session, and a role where it matters.
- [ ] Errors sent to clients go through `ClientError` (client-safe) or `sendSafeError`. Never send `err.message` for server faults.
- [ ] Route input is validated and list sizes are capped (`parseLimit`, `capLimit`, `parseOffset` in `src/shared/utils/validation.js`).
- [ ] Uploads use `filing` with `maxFileSize` and `allowedTypes`, and `FILING_BASE_DIR` is outside the source tree.
- [ ] `TRUST_PROXY` set behind a TLS proxy, and `CORS_ORIGINS` set only for origins you trust.
- [ ] `CSP_MODE` left at `enforce`. Add any new external origin to the policy rather than turning it off.
- [ ] Settings secrets come from `SETTINGS_SECRET`. Rotate with `settings.rotateSecret(newSecret)`.
- [ ] `npx nooblyjs doctor` passes, and `npm audit --omit=dev` shows no high findings.

## 9. Growing the app with the appservice loader

For a larger app, let the `appservice` loader mount your code from fixed folders instead of wiring every file by hand. It requires every `.js` file in these folders and calls each with `(type, options, eventEmitter)`:

| Folder | What it holds |
|--------|---------------|
| `src/data/` | Data containers and seed records |
| `src/services/` | Domain logic |
| `src/routes/` | Express routes |
| `src/views/` | Pages, or a static `index.html` |
| `src/activities/` | Background activities |

The loader reads these folders relative to the process working directory, so start the app from the project root. Options it uses: `name`, `baseUrl` (default `/`) and `express-app`. Before relying on the exact wiring, read `src/appservice/index.js`, which is the source of truth.

Extend `appRouteBase`, `appServiceBase`, `appDataBase`, `appViewBase` or `appWorkerBase` (in `src/appservice/baseClasses/`) to get the base URL handling and the service wiring. Use the loader when the app has many routes; a single `app.js` is simpler for a small one.

## 10. Testing

Test each layer in isolation, and test the whole app once.

- **Unit tests (Jest or node:test).** Create services with the `memory` providers, then exercise your code. Inject mock dependencies through the `dependencies` option. Clean up timers and handles in `afterEach`.
- **Route tests.** Run the Express app with `supertest`, using a token from `authservice.createApiToken`.
- **Contract tests.** The `testing` kit (`nooblyjs-core/testing`) provides provider contract suites. Run them against any provider you add.
- **UI tests.** Playwright can start the app with `ALLOW_NOAUTH=1` for pages that do not need a login. Keep the browser tests for the pages that matter.
- **Test data.** Write temporary data under `.temp/` (for example `.temp/tests/data/`), never the repo root.

```javascript
// test/orders.test.js
const { EventEmitter } = require('node:events');
const express = require('express');
const registry = require('nooblyjs-core');

describe('orders', () => {
  let app, dataService;
  beforeAll(() => {
    app = express();
    app.use(express.json());
    registry.initialize(app, new EventEmitter(), { security: { servicesAuth: { requireLogin: false } } });
    dataService = registry.dataService('memory');
  });
  afterAll(async () => {
    await registry.shutdown();
  });

  it('stores an order and returns its id', async () => {
    await dataService.createContainer('orders');
    const id = await dataService.add('orders', { customer: 'Ada', total: 40 });
    expect((await dataService.getByUuid('orders', id)).total).toBe(40);
  });
});
```

## 11. Deployment

- **Container.** The framework's `Dockerfile` uses `node:24-alpine`, runs as a non-root user, has a health check on `/health/live`, and needs a `.application` volume. It refuses to start without `SESSION_SECRET` and API keys.
- **Shared state.** Behind more than one instance, set `REDIS_URL` and `CLUSTER_MODE=true`. Cluster mode refuses process-local providers at start-up, so logins, invitations and scheduled fires are shared.
- **Shutdown.** Send `SIGTERM`. The registry stops servers, flushes services, then exits. `SHUTDOWN_TIMEOUT_MS` limits how long it waits.
- **Storage.** Mount persistent volumes for `.application/` (logs, data, sessions) and `FILING_BASE_DIR`. Back them up.

## 12. Service map

| Need | Service | Factory | Typical providers |
|------|---------|---------|-------------------|
| Log events | Logging | `logger()` | memory, file, api |
| Fast reads | Caching | `cache()` | memory, redis, memcached, file |
| Records | DataService | `dataService()` | memory, file, mongodb, api |
| Files | Filing | `filing()` | local, s3, ftp, git, gcp |
| Work queues | Queueing | `queue()` | memory, redis, rabbitmq, activemq |
| Slow jobs | Working | `working()` | default, api |
| Multi-step jobs | Workflow | `workflow()` | memory, api |
| Recurring jobs | Scheduling | `scheduling()` | memory |
| Keyword and meaning search | Searching | `searching()` | memory, vector, solr |
| Ask documents | Knowledge | `knowledge()` | default |
| AI models | AI Service | `aiservice()` | anthropic, openai, bedrock, vertex, mock |
| Users and tokens | AuthService | `authservice()` | file, memory, passport, google, azure |
| Settings and flags | Settings | `settings()` | file, encrypted |
| Outbound HTTP | Fetching | `fetching()` | node, axios |
| Events and webhooks | Notifying | `notifying()` | default, api |
| Metrics | Measuring | `measuring()` | default, api |
| Tracing | Telemetry | `telemetry` option | OpenTelemetry (optional) |
| Agent access | MCP | `mcp.enabled` option | (built in) |
| API docs | OpenAPI | `/services/api/openapi.json` | (built in) |
| Folder-based app | Appservice | `appservice()` | default |

## 13. Where to go next

- [Concise usage guide](.claude/steering/Usage%20Guide%20Concise.md) for quick examples.
- [Usage guide](.claude/steering/Usage%20Guide.md) for the full reference.
- [Feature specs](.claude/steering/features/index.md) for the design behind each capability.
- `npx nooblyjs add endpoint GET /hello` and `npx nooblyjs add service <name>` to extend an app.
