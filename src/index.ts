import { Hono } from 'hono';
import { cors } from 'hono/cors';

// Node.js vs Bun server bootstrap
const isBun = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined';

const ZEN_BASE = process.env.ZEN_BASE_URL || 'https://opencode.ai/zen/v1';
const ZEN_KEY = process.env.ZEN_API_KEY || 'public';
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const REFRESH_INTERVAL = parseInt(process.env.MODEL_REFRESH_INTERVAL || '3600', 10) * 1000;
const PORT = parseInt(process.env.PORT || '8080', 10);
const PROXY_URL = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';

// In-memory model cache
let freeModels: string[] = [];
let lastRefresh = 0;
let rateStats: Record<string, { count: number; last: number }> = {};

// Build a fetch function that supports proxy
async function buildFetch() {
  if (!PROXY_URL) return fetch;
  // Try undici ProxyAgent (Node.js / Bun with undici)
  try {
    const { ProxyAgent, fetch: undiciFetch } = await import('undici');
    const agent = new ProxyAgent(PROXY_URL);
    return (url: string | URL | Request, init?: RequestInit) =>
      (undiciFetch as unknown as typeof fetch)(url as string, { ...init, dispatcher: agent } as RequestInit);
  } catch {
    // Bun native proxy support
    return (url: string | URL | Request, init?: RequestInit) =>
      fetch(url, { ...(init || {}), proxy: PROXY_URL } as RequestInit & { proxy: string });
  }
}

const proxiedFetch = await buildFetch();

async function refreshFreeModels(): Promise<string[]> {
  try {
    const resp = await proxiedFetch(`${ZEN_BASE}/models`, {
      headers: { Authorization: `Bearer ${ZEN_KEY}` },
      signal: AbortSignal.timeout(15000),
    } as RequestInit);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json() as { data?: Array<{ id: string }> };
    const models = (data.data || []).map((m: { id: string }) => m.id).filter(id => id.toLowerCase().includes('free'));
    if (models.length > 0) {
      freeModels = models;
      lastRefresh = Date.now();
      console.log(`[zen2api] Refreshed ${models.length} free models: ${models.join(', ')}`);
    }
    return freeModels;
  } catch (e) {
    console.error('[zen2api] Model refresh failed:', e);
    return freeModels;
  }
}

async function getFreeModels(): Promise<string[]> {
  if (freeModels.length === 0 || Date.now() - lastRefresh > REFRESH_INTERVAL) {
    await refreshFreeModels();
  }
  return freeModels;
}

// Periodic refresh
setInterval(() => refreshFreeModels(), REFRESH_INTERVAL);

// Initial load
await refreshFreeModels();

const app = new Hono();

app.use('*', cors({
  origin: '*',
  allowHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
  allowMethods: ['GET', 'POST', 'OPTIONS'],
}));

// Auth middleware
app.use('/v1/*', async (c, next) => {
  if (!AUTH_TOKEN) return next();
  const header = c.req.header('Authorization') || c.req.header('x-api-key') || '';
  const token = header.replace(/^Bearer\s+/i, '');
  if (token !== AUTH_TOKEN) {
    return c.json({ error: { message: 'Unauthorized', type: 'auth_error' } }, 401);
  }
  return next();
});

app.get('/health', (c) => c.json({
  status: 'ok',
  service: 'zen2api',
  models: freeModels.length,
  lastRefresh: lastRefresh ? new Date(lastRefresh).toISOString() : 'never',
  proxy: PROXY_URL ? PROXY_URL.replace(/:\/\/[^@]*@/, '://***@') : 'none',
}));

app.get('/v1/models', async (c) => {
  const models = await getFreeModels();
  const now = Math.floor(Date.now() / 1000);
  return c.json({
    object: 'list',
    data: models.map(id => ({ id, object: 'model', created: now, owned_by: 'zen' })),
  });
});

app.post('/v1/chat/completions', async (c) => {
  const body = await c.req.text();
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(body); } catch {
    return c.json({ error: { message: 'Invalid JSON', type: 'invalid_request' } }, 400);
  }

  const model = String(parsed.model || '');
  const models = await getFreeModels();

  if (model && !models.includes(model)) {
    return c.json({
      error: {
        message: `Model '${model}' is not available. Free models: ${models.join(', ')}`,
        type: 'invalid_request_error',
      }
    }, 400);
  }

  const isStream = Boolean(parsed.stream);

  const resp = await proxiedFetch(`${ZEN_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${ZEN_KEY}`,
    },
    body,
    signal: AbortSignal.timeout(120000),
  } as RequestInit);

  if (resp.status === 429) {
    const errText = await resp.text();
    const prev = rateStats[model] || { count: 0, last: 0 };
    rateStats[model] = { count: prev.count + 1, last: Date.now() };
    console.warn(`[zen2api] Rate limited: ${model} (total: ${rateStats[model].count})`);
    return c.json({ error: { message: 'Rate limited by upstream', type: 'rate_limit_error', detail: errText.slice(0, 200) } }, 429);
  }

  if (!resp.ok) {
    const errText = await resp.text();
    return c.json({ error: { message: errText.slice(0, 500), type: 'upstream_error' } }, 502);
  }

  if (isStream) {
    return new Response(resp.body as ReadableStream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  const data = await resp.json();
  return c.json(data as Record<string, unknown>);
});

app.get('/v1/rate-stats', (c) => c.json(rateStats));

app.get('/v1/refresh', async (c) => {
  const models = await refreshFreeModels();
  return c.json({ refreshed: true, models });
});

console.log(`[zen2api] Starting on port ${PORT}, proxy: ${PROXY_URL || 'none'}`);

if (isBun) {
  // Bun native server - export handled below
  (globalThis as Record<string, unknown>).__bunExport = { port: PORT, fetch: app.fetch };
} else {
  // Node.js server via @hono/node-server
  const { serve } = await import('@hono/node-server');
  serve({ fetch: app.fetch, port: PORT });
}

export default isBun
  ? ((globalThis as Record<string, unknown>).__bunExport as { port: number; fetch: typeof app.fetch })
  : { port: PORT, fetch: app.fetch };
