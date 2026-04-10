#!/usr/bin/env node
/**
 * Claude Code Proxy
 * 
 * Receives standard Anthropic API requests, injects Claude Code
 * credentials, and forwards to api.anthropic.com with streaming.
 * 
 * The three magic ingredients:
 *   1. anthropic-beta: claude-code-20250219
 *   2. System prompt: "You are Claude Code..."
 *   3. API key from a Claude Code subscription with overage enabled
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

// ── Config ────────────────────────────────────────────────────────
const CONFIG_PATH = path.join(__dirname, 'config.json');
let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (e) {
  console.error(`Failed to read config.json: ${e.message}`);
  process.exit(1);
}

const PORT = config.port || 8082;
const KEYS = config.keys || [];
const CLAUDE_CODE_BETA = 'claude-code-20250219';
const SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

// ── Key rotation ──────────────────────────────────────────────────
let keyIndex = 0;

function getNextKey() {
  const entry = KEYS[keyIndex % KEYS.length];
  keyIndex++;
  return entry;
}

function getKeyByName(name) {
  return KEYS.find(k => k.name === name);
}

// ── Request handler ───────────────────────────────────────────────
const server = http.createServer((req, res) => {
  // Health check
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', keys: KEYS.length, strategy: config.strategy }));
    return;
  }

  // Status endpoint
  if (req.method === 'GET' && req.url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'running',
      port: PORT,
      keys: KEYS.map(k => ({ name: k.name, key: k.key.slice(0, 20) + '...' })),
      strategy: config.strategy,
      requestsServed: keyIndex
    }));
    return;
  }

  // Only proxy POST to /v1/messages*
  if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Only POST /v1/messages is proxied' }));
    return;
  }

  // ── Auth check ──────────────────────────────────────────────
  const clientKey = req.headers['x-api-key'] || '';
  
  // Use the client's own key by default (passthrough mode)
  // Fall back to config keys only if client sends no key
  let selectedKey;
  let keySource;
  if (clientKey) {
    selectedKey = { name: 'client', key: clientKey };
    keySource = 'passthrough';
  } else if (KEYS.length) {
    selectedKey = getNextKey();
    keySource = 'config';
  } else {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'No API key provided' }));
    return;
  }

  // ── Collect body ────────────────────────────────────────────
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }

    // ── Inject system prompt ──────────────────────────────────
    const ccSystemBlock = { type: 'text', text: SYSTEM_PROMPT };

    if (!body.system) {
      body.system = [ccSystemBlock];
    } else if (typeof body.system === 'string') {
      // Convert string system to array, prepend ours
      body.system = [ccSystemBlock, { type: 'text', text: body.system }];
    } else if (Array.isArray(body.system)) {
      body.system.unshift(ccSystemBlock);
    }

    // ── Build upstream headers ────────────────────────────────
    const upstreamHeaders = {
      'Content-Type': 'application/json',
      'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
      'x-api-key': selectedKey.key,
    };

    // Merge anthropic-beta: ensure claude-code-20250219 is present
    const clientBeta = req.headers['anthropic-beta'] || '';
    const betaParts = clientBeta ? clientBeta.split(',').map(s => s.trim()) : [];
    if (!betaParts.includes(CLAUDE_CODE_BETA)) {
      betaParts.unshift(CLAUDE_CODE_BETA);
    }
    upstreamHeaders['anthropic-beta'] = betaParts.join(',');

    // Pass through useful headers
    if (req.headers['accept']) upstreamHeaders['accept'] = req.headers['accept'];

    const payload = JSON.stringify(body);
    upstreamHeaders['content-length'] = Buffer.byteLength(payload);

    // ── Forward to Anthropic ──────────────────────────────────
    const startTime = Date.now();
    const upstreamReq = https.request({
      hostname: 'api.anthropic.com',
      port: 443,
      path: req.url,
      method: 'POST',
      headers: upstreamHeaders,
    }, (upstreamRes) => {
      const elapsed = Date.now() - startTime;
      const model = body.model || '?';
      const isStream = body.stream === true;

      console.log(`[${new Date().toISOString()}] [${keySource}] ${selectedKey.name} → ${model} ${isStream ? '(stream)' : ''} → ${upstreamRes.statusCode} (${elapsed}ms)`);

      // If 429, try next key (one retry)
      if (upstreamRes.statusCode === 429 && KEYS.length > 1) {
        const nextKey = getNextKey();
        if (nextKey.name !== selectedKey.name) {
          console.log(`  ↳ 429 on ${selectedKey.name}, retrying with ${nextKey.name}`);
          upstreamHeaders['x-api-key'] = nextKey.key;
          
          const retryReq = https.request({
            hostname: 'api.anthropic.com',
            port: 443,
            path: req.url,
            method: 'POST',
            headers: upstreamHeaders,
          }, (retryRes) => {
            console.log(`  ↳ Retry → ${retryRes.statusCode}`);
            res.writeHead(retryRes.statusCode, retryRes.headers);
            retryRes.pipe(res);
          });
          retryReq.on('error', (e) => {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Retry upstream error: ${e.message}` }));
          });
          retryReq.write(payload);
          retryReq.end();
          // Consume the 429 response
          upstreamRes.resume();
          return;
        }
      }

      // Pass through response headers + body (streaming or not)
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      upstreamRes.pipe(res);
    });

    upstreamReq.on('error', (e) => {
      console.error(`Upstream error: ${e.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Upstream error: ${e.message}` }));
    });

    upstreamReq.write(payload);
    upstreamReq.end();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n⚔️  Claude Code Proxy running on http://127.0.0.1:${PORT}`);
  console.log(`   Keys loaded: ${KEYS.map(k => k.name).join(', ')}`);
  console.log(`   Strategy: ${config.strategy}`);
  console.log(`   Endpoints:`);
  console.log(`     POST /v1/messages  → proxied to Anthropic`);
  console.log(`     GET  /health       → health check`);
  console.log(`     GET  /status       → key status\n`);
});
