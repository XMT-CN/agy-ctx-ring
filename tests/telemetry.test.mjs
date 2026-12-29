import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';

import {
  computeMetricsSig,
  createSingleInstanceGuard,
  getDevToolsPortCandidates,
  isSupportedTargetUrl,
  LoopbackWebSocket,
  normalizeLoopbackWsUrl,
  readActivePortFromFile,
} from '../sidecars/ctx_ring/cdp_injector.mjs';
import {
  clearDiscoveryCache,
  discoverLanguageServer,
  parseDaemonDiscoveryRecord,
  sendCompactCommand,
} from '../sidecars/ctx_ring/ls_client.mjs';
import {
  CACHE_IDLE_THRESHOLDS,
  CACHE_WARN_GATES,
  DECODE_TPS_GATES,
  estimateTokensCjk,
  getCacheIdlePolicy,
  normalizeModelKey,
  readConversationMetrics,
} from '../sidecars/ctx_ring/telemetry.mjs';
import { buildInjectedScript } from '../sidecars/ctx_ring/ui_shared.mjs';

function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeVarintField(fn, val) {
  if (val === undefined || val === null) return Buffer.alloc(0);
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
}

function encodeBytesField(fn, buf) {
  if (!buf || buf.length === 0) return Buffer.alloc(0);
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeDuration(sec) {
  if (sec === null || sec === undefined) return Buffer.alloc(0);
  const whole = Math.floor(sec);
  const nanos = Math.round((sec - whole) * 1e9);
  return Buffer.concat([
    encodeVarintField(1, whole),
    encodeVarintField(2, nanos),
  ]);
}

function encodeKvEntry(key, val) {
  return Buffer.concat([
    encodeBytesField(1, Buffer.from(String(key), 'utf8')),
    encodeBytesField(2, Buffer.from(String(val), 'utf8')),
  ]);
}

function encodeGenMetadata({
  input = 1000,
  cacheRead = 0,
  output = 0,
  ttftSec = 1.0,
  streamingSec = null,
  m19 = '',
  m21 = '',
  kv = null,
}) {
  const usage = Buffer.concat([
    encodeVarintField(2, input),
    encodeVarintField(3, output),
    encodeVarintField(5, cacheRead),
  ]);
  const kvBufs = Array.isArray(kv)
    ? kv.map(([k, v]) => encodeBytesField(20, encodeKvEntry(k, v)))
    : [];
  const meta = Buffer.concat([
    encodeBytesField(4, usage),
    ttftSec !== null ? encodeBytesField(11, encodeDuration(ttftSec)) : Buffer.alloc(0),
    streamingSec !== null ? encodeBytesField(12, encodeDuration(streamingSec)) : Buffer.alloc(0),
    m19 ? encodeBytesField(19, Buffer.from(m19, 'utf8')) : Buffer.alloc(0),
    ...kvBufs,
    m21 ? encodeBytesField(21, Buffer.from(m21, 'utf8')) : Buffer.alloc(0),
  ]);
  return encodeBytesField(1, meta);
}

function encodeStepMeta({ startSec = null, endSec = null }) {
  return Buffer.concat([
    startSec !== null ? encodeBytesField(1, encodeDuration(startSec)) : Buffer.alloc(0),
    endSec !== null ? encodeBytesField(8, encodeDuration(endSec)) : Buffer.alloc(0),
  ]);
}

function withTempConvDb(rows, fn) {
  const root = mkdtempSync(join(tmpdir(), 'acr-test-'));
  const convDir = join(root, 'conversations');
  const brainDir = join(root, 'brain');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  const convId = '11111111-2222-3333-4444-555555555555';
  const dbPath = join(convDir, `${convId}.db`);

  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
  const stmt = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
  rows.forEach((row, i) => {
    stmt.run(i + 1, encodeGenMetadata(row));
  });
  db.close();

  try {
    return fn({ convId, convDir, brainDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('DECODE_TPS_GATES matches shared GemiPulse contract', () => {
  assert.deepEqual(DECODE_TPS_GATES, {
    minTps: 5,
    maxTps: 1000,
    primaryMinStreamingSec: 0.8,
    primaryMinOutputTokens: 50,
    fallbackMinStreamingSec: 0.2,
    fallbackMinOutputTokens: 10,
  });
});

test('normalizeModelKey groups effort tiers and handles m21 fallback', () => {
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen', 'Gemini 4 Hydrogen (High)'),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen', 'Gemini 4 Hydrogen (XHigh)'),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('  Gemini-4-Carbon  ', 'Gemini 4 Carbon (High)'),
    'gemini-4-carbon'
  );
  assert.equal(
    normalizeModelKey(Buffer.from(''), Buffer.from('Gemini 4 Hydrogen (XHigh)')),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('unknown', 'Claude Opus 5.5 (High)'),
    'claude-opus-5-5'
  );
  assert.equal(normalizeModelKey('', ''), '');

  // Real DB m19/m21 split alignments
  assert.equal(
    normalizeModelKey('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'),
    'claude-opus-5-5'
  );
  assert.equal(
    normalizeModelKey('', 'Claude Opus 5.5 (High)'),
    'claude-opus-5-5'
  );
  assert.equal(
    normalizeModelKey('', 'Claude Opus 5.5 (Thinking)'),
    'claude-opus-5-5'
  );
  assert.equal(
    normalizeModelKey('claude-opus-4-6-thinking', ''),
    'claude-opus-4-6'
  );
  assert.equal(
    normalizeModelKey('', 'Claude Opus 4.6 (Thinking)'),
    'claude-opus-4-6'
  );
  assert.equal(
    normalizeModelKey('claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)'),
    'claude-sonnet-4-6'
  );
  assert.equal(
    normalizeModelKey('', 'Claude Sonnet 4.6 (Thinking)'),
    'claude-sonnet-4-6'
  );
  assert.equal(
    normalizeModelKey('gemini-3.8-flash-n', 'Gemini 3.8 Flash (High)'),
    'gemini-3-8-flash'
  );
  assert.equal(
    normalizeModelKey('gemini-3.8-flash-n', ''),
    'gemini-3-8-flash'
  );
  assert.equal(
    normalizeModelKey('', 'Gemini 3.8 Flash (High)'),
    'gemini-3-8-flash'
  );

  // Orchestrator / worker special alignments
  assert.equal(
    normalizeModelKey('gemini-flash-worker-agy', 'Gemini 4 Hydrogen (Orchestrator)'),
    'gemini-flash-worker-agy'
  );
  assert.equal(
    normalizeModelKey('', 'Gemini 4 Hydrogen (Orchestrator)'),
    'gemini-flash-worker-agy'
  );
  assert.equal(
    normalizeModelKey('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'),
    'gemini-pro-orchestrator-neon'
  );
  assert.equal(
    normalizeModelKey('', 'Orchestrator (Neon)'),
    'gemini-pro-orchestrator-neon'
  );
  assert.equal(
    normalizeModelKey('gemini-pro-orchestrator', 'Orchestrator (Carbon)'),
    'gemini-pro-orchestrator'
  );
  assert.equal(
    normalizeModelKey('', 'Orchestrator (Carbon)'),
    'gemini-pro-orchestrator'
  );
  assert.equal(
    normalizeModelKey('gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'),
    'gemini-pro-orchestrator-argon'
  );
  assert.equal(
    normalizeModelKey('', 'Orchestrator (Argon)'),
    'gemini-pro-orchestrator-argon'
  );

  // Preserve -tiered- billing keys while stripping non-billing tier suffixes
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-tiered-high', 'Gemini 4 Hydrogen (High)'),
    'gemini-4-hydrogen-tiered-high'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-tiered-medium', 'Gemini 4 Hydrogen (Medium)'),
    'gemini-4-hydrogen-tiered-medium'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-tiered-xhigh', 'Gemini 4 Hydrogen (XHigh)'),
    'gemini-4-hydrogen-tiered-xhigh'
  );
  assert.equal(
    normalizeModelKey('claude-opus-5-5-high-thinking', ''),
    'claude-opus-5-5'
  );
  assert.equal(
    normalizeModelKey('claude-opus-5-5-medium-thinking', ''),
    'claude-opus-5-5'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-default', ''),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-standard', ''),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-base', ''),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-minimal', ''),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-lite', ''),
    'gemini-4-hydrogen'
  );
  assert.equal(
    normalizeModelKey('gemini-4-hydrogen-low', ''),
    'gemini-4-hydrogen'
  );
});

test('mixed m19 and missing-m19 rows of same model do not split distinctModelCount', () => {
  withTempConvDb(
    [
      { output: 1200, ttftSec: 1.5, streamingSec: 10.0, m19: 'claude-opus-5-5-high', m21: 'Claude Opus 5.5 (High)' },
      { output: 600, ttftSec: 1.2, streamingSec: 5.0, m19: '', m21: 'Claude Opus 5.5 (High)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.distinctModelCount, 1);
      assert.ok(Math.abs(m.decodeTps - 120) < 1e-6);
      assert.ok(Math.abs(m.sessionDecodeTps - 120) < 1e-6);
    }
  );

  withTempConvDb(
    [
      { output: 1500, ttftSec: 0.8, streamingSec: 5.0, m19: 'gemini-3.8-flash-n', m21: 'Gemini 3.8 Flash (High)' },
      { output: 900, ttftSec: 0.7, streamingSec: 3.0, m19: '', m21: 'Gemini 3.8 Flash (High)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.distinctModelCount, 1);
      assert.ok(Math.abs(m.decodeTps - 300) < 1e-6);
    }
  );

  withTempConvDb(
    [
      { output: 1000, ttftSec: 1.0, streamingSec: 4.0, m19: 'gemini-flash-worker-agy', m21: 'Gemini 4 Hydrogen (Orchestrator)' },
      { output: 500, ttftSec: 1.0, streamingSec: 2.0, m19: '', m21: 'Gemini 4 Hydrogen (Orchestrator)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.distinctModelCount, 1);
      assert.ok(Math.abs(m.decodeTps - 250) < 1e-6);
    }
  );
});

test('primary clean gate removes <0.8s flush spikes and 50s stalls without altering modelTimeSec or totalOutput', () => {
  withTempConvDb(
    [
      // Normal steps: 2800 / 10 = 280 tok/s
      { output: 2800, ttftSec: 2.0, streamingSec: 10.0, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (High)' },
      { output: 1400, ttftSec: 1.5, streamingSec: 5.0, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (XHigh)' },
      // Fake high flush (< 0.8s, > 1000 tok/s): 800 / 0.5 = 1600 tok/s
      { output: 800, ttftSec: 1.0, streamingSec: 0.5, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (High)' },
      // Sub-0.8s burst within [5, 1000]: excluded when primary clean samples exist!
      { output: 300, ttftSec: 1.0, streamingSec: 0.5, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (High)' },
      // Stalled network chunk (50s, < 5 tok/s): 60 / 50 = 1.2 tok/s
      { output: 60, ttftSec: 3.0, streamingSec: 50.0, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (High)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.ok(Math.abs(m.decodeTps - 280) < 1e-6);
      assert.ok(Math.abs(m.sessionDecodeTps - 280) < 1e-6);
      assert.equal(m.distinctModelCount, 1);
      // lastDecodeTps ignores the 1.2 tok/s stall and reflects the 300 / 0.5 = 600 tok/s fallback-valid step
      assert.ok(Math.abs(m.lastDecodeTps - 600) < 1e-6);
      // Red-line invariance: totals must include EVERY step
      assert.equal(m.totalOutput, 2800 + 1400 + 800 + 300 + 60);
      assert.ok(Math.abs(m.modelTimeSec - (12 + 6.5 + 1.5 + 1.5 + 53)) < 1e-6);
    }
  );
});

test('short-session fallback gate handles 30 tok / 0.4s without showing null', () => {
  withTempConvDb(
    [
      { output: 30, ttftSec: 0.8, streamingSec: 0.4, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (High)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.ok(Math.abs(m.decodeTps - 75) < 1e-6);
      assert.ok(Math.abs(m.sessionDecodeTps - 75) < 1e-6);
      assert.ok(Math.abs(m.lastDecodeTps - 75) < 1e-6);
      assert.equal(m.distinctModelCount, 1);
    }
  );
});

test('model switching tracks active model TPS separately from session average', () => {
  // Fast -> Slow (Hydrogen -> Carbon)
  withTempConvDb(
    [
      { output: 2800, ttftSec: 1.0, streamingSec: 10.0, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (XHigh)' },
      { output: 950, ttftSec: 4.0, streamingSec: 10.0, m19: 'gemini-4-carbon', m21: 'Gemini 4 Carbon (High)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.distinctModelCount, 2);
      assert.ok(Math.abs(m.decodeTps - 95) < 1e-6);
      assert.ok(Math.abs(m.sessionDecodeTps - (3750 / 20)) < 1e-6);
    }
  );

  // Slow -> Fast (Neon -> Hydrogen)
  withTempConvDb(
    [
      { output: 1400, ttftSec: 2.0, streamingSec: 10.0, m19: 'gemini-4-neon', m21: 'Gemini 4 Neon (XHigh)' },
      { output: 2800, ttftSec: 1.0, streamingSec: 10.0, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (High)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.distinctModelCount, 2);
      assert.ok(Math.abs(m.decodeTps - 280) < 1e-6);
      assert.ok(Math.abs(m.sessionDecodeTps - (4200 / 20)) < 1e-6);
    }
  );

  // Switch to a model whose only step failed/stalled falls back to sessionDecodeTps
  withTempConvDb(
    [
      { output: 1400, ttftSec: 2.0, streamingSec: 10.0, m19: 'gemini-4-neon', m21: 'Gemini 4 Neon (XHigh)' },
      { output: 60, ttftSec: 2.0, streamingSec: 50.0, m19: 'gemini-4-hydrogen', m21: 'Gemini 4 Hydrogen (High)' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.distinctModelCount, 1);
      assert.ok(Math.abs(m.decodeTps - 140) < 1e-6);
      assert.ok(Math.abs(m.sessionDecodeTps - 140) < 1e-6);
    }
  );
});

test('ui_shared popover renders single-line for 1 model and dual-line for >1 models', () => {
  const script = buildInjectedScript();
  const createdButtons = [];
  const makeEl = (tag) => {
    const listeners = Object.create(null);
    const attrs = Object.create(null);
    const el = {
      tagName: tag,
      style: {},
      children: [],
      parentNode: null,
      nextElementSibling: null,
      isConnected: true,
      classList: { add() {}, remove() {} },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k]; },
      removeAttribute(k) { delete attrs[k]; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatch(type, ev = {}) {
        for (const fn of listeners[type] || []) fn({ stopPropagation() {}, target: el, ...ev });
      },
      appendChild(c) { c.parentNode = el; this.children.push(c); },
      insertBefore(c) { c.parentNode = el; this.children.unshift(c); },
      insertAdjacentElement(pos, c) {
        if (pos === 'beforebegin') {
          c.parentNode = el.parentNode;
          c.nextElementSibling = el;
        }
      },
      remove() {},
      getBoundingClientRect() { return { left: 10, right: 100, top: 200, bottom: 220, width: 800, height: 28 }; },
      closest() { return null; },
      contains() { return false; },
      innerHTML: '',
      textContent: '',
    };
    if (tag === 'button') createdButtons.push(el);
    return el;
  };
  const popEl = makeEl('div');
  const triggerEl = makeEl('button');
  triggerEl.parentNode = makeEl('div');
  const doc = {
    body: makeEl('body'),
    head: makeEl('head'),
    getElementById(id) { return id === 'agy-ctx-ring-pop' ? popEl : null; },
    createElement(tag) { return makeEl(tag); },
    querySelectorAll(sel) {
      if (sel.indexOf('permissions-selector-trigger') >= 0) return [triggerEl];
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ctx = {
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      location: { pathname: `/c/${convId}` },
    },
    document: doc,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    queueMicrotask,
    Promise,
    Number,
    Math,
    String,
    Array,
    Object,
    Set,
    Map,
    Boolean,
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(script, ctx);

  const api = ctx.window.__agyCtxRing;
  assert.ok(api && typeof api.update === 'function');
  const sessionBtn = createdButtons.find((b) => b.getAttribute('data-panel') === 'session');
  assert.ok(sessionBtn, 'session segment button mounted');

  // Open session popover
  sessionBtn.dispatch('click');

  // Case 1: single model -> single line 输出速度 (TPS)
  api.update({
    conversationId: convId,
    turns: 3,
    steps: 10,
    modelTimeSec: 42,
    toolTimeSec: 5,
    avgTtftSec: 1.5,
    decodeTps: 264,
    sessionDecodeTps: 264,
    distinctModelCount: 1,
    usedPct: 12,
    totalTokens: 5000,
  });
  assert.ok(sessionBtn.innerHTML.includes('3 轮 10 步 · 264 tok/s'));
  assert.ok(popEl.innerHTML.includes('输出速度 (TPS)'));
  assert.ok(popEl.innerHTML.includes('264 tok/s'));
  assert.ok(!popEl.innerHTML.includes('全程综合速度'));

  // Case 2: multi-model -> two lines 当前模型速度 (TPS) + 全程综合速度
  api.update({
    conversationId: convId,
    turns: 4,
    steps: 12,
    modelTimeSec: 55,
    toolTimeSec: 7,
    avgTtftSec: 1.8,
    decodeTps: 97,
    sessionDecodeTps: 219,
    distinctModelCount: 2,
    usedPct: 18,
    totalTokens: 8000,
  });
  assert.ok(sessionBtn.innerHTML.includes('4 轮 12 步 · 97 tok/s'));
  assert.ok(popEl.innerHTML.includes('当前模型速度 (TPS)'));
  assert.ok(popEl.innerHTML.includes('97 tok/s'));
  assert.ok(popEl.innerHTML.includes('全程综合速度'));
  assert.ok(popEl.innerHTML.includes('219 tok/s'));
  assert.ok(!popEl.innerHTML.includes('>输出速度 (TPS)<'));

  // Verify computeMetricsSig tracks sessionDecodeTps and distinctModelCount
  const s1 = computeMetricsSig({
    conversationId: 'c1', usedTokens: 10, limitTokens: 100, model: 'm', turns: 1, steps: 1,
    modelTimeSec: 10, toolTimeSec: 0, decodeTps: 200, sessionDecodeTps: 200, distinctModelCount: 1,
    totalTokens: 100, lastCacheTokens: 0, cumCacheTokens: 0, requestCount: 1, breakdown: [],
  });
  const s2 = computeMetricsSig({
    conversationId: 'c1', usedTokens: 10, limitTokens: 100, model: 'm', turns: 1, steps: 1,
    modelTimeSec: 10, toolTimeSec: 0, decodeTps: 200, sessionDecodeTps: 150, distinctModelCount: 2,
    totalTokens: 100, lastCacheTokens: 0, cumCacheTokens: 0, requestCount: 1, breakdown: [],
  });
  assert.notEqual(s1, s2);
});

test('v1.3.0: ls_client discovers active hub daemon and sends /compact ConnectRPC', async () => {
  const recHttp = parseDaemonDiscoveryRecord(
    { pid: process.pid, httpsPort: 0, httpPort: 63992, csrfToken: 'tok-abc', lsVersion: '2.42.0', subclientType: 'hub' },
    'hub_63992.json',
    1000
  );
  assert.equal(recHttp.scheme, 'http');
  assert.equal(recHttp.port, 63992);
  assert.equal(recHttp.isHub, true);
  assert.equal(recHttp.rank, 3);

  const recHttps = parseDaemonDiscoveryRecord(
    { pid: process.pid, httpsPort: 62700, httpPort: 0, csrfToken: 'tok-tls' },
    'ls_62700.json',
    2000
  );
  assert.equal(recHttps.scheme, 'https');
  assert.equal(recHttps.port, 62700);
  assert.equal(recHttps.rank, 2);

  let received = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url.endsWith('/GetCascadeModelConfigData')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ clientModelConfigs: [{ modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } }] }));
        return;
      }
      if (req.url.endsWith('/GetSlashCommands')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            commands: [
              {
                info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM', icon: 'collapse_all' },
                title: 'compact',
              },
            ],
          })
        );
        return;
      }
      received = {
        method: req.method,
        url: req.url,
        csrf: req.headers['x-codeium-csrf-token'],
        proto: req.headers['connect-protocol-version'],
        msgId: req.headers['x-client-message-id'],
        body,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const root = mkdtempSync(join(tmpdir(), 'acr-ls-'));
  try {
    // Write a stale dead-PID file + a live ls file + a live hub file pointing to our mock server
    writeFileSync(
      join(root, 'hub_dead.json'),
      JSON.stringify({ pid: 999999, httpsPort: 0, httpPort: 1, csrfToken: 'dead' })
    );
    writeFileSync(
      join(root, 'ls_other.json'),
      JSON.stringify({ pid: process.pid, httpsPort: 0, httpPort: 2, csrfToken: 'ls-tok' })
    );
    writeFileSync(
      join(root, 'hub_live.json'),
      JSON.stringify({ pid: process.pid, httpsPort: 0, httpPort: port, csrfToken: 'secret-csrf', subclientType: 'hub' })
    );

    clearDiscoveryCache();
    const found = discoverLanguageServer({
      daemonDirs: [root],
      forceRefresh: true,
      checkPid: (pid) => pid === process.pid,
    });
    assert.ok(found);
    assert.equal(found.port, port);
    assert.equal(found.scheme, 'http');

    const res = await sendCompactCommand('11111111-2222-3333-4444-555555555555', {
      daemonDirs: [root],
      checkPid: (pid) => pid === process.pid,
    });
    assert.equal(res.ok, true);
    assert.equal(res.via, 'rpc');
    assert.equal(received.method, 'POST');
    assert.equal(received.url, '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage');
    assert.equal(received.csrf, 'secret-csrf');
    assert.equal(received.proto, '1');
    assert.ok(received.msgId && received.msgId.startsWith('acr-'));
    assert.deepEqual(received.body, {
      cascadeId: '11111111-2222-3333-4444-555555555555',
      items: [
        {
          item: {
            slashCommand: {
              info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM', icon: 'collapse_all' },
            },
          },
        },
      ],
    });
  } finally {
    clearDiscoveryCache();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('v1.3.0: telemetry tracks cacheMissStreak accurately (no false alarm on Turn 1 or single model switch)', () => {
  // Case A: Turn 1 cold -> Turn 2 miss -> Turn 3 miss => streak 2
  withTempConvDb(
    [
      { input: 30000, cacheRead: 0, output: 100, m21: 'Gemini 4 Neon' },
      { input: 32000, cacheRead: 0, output: 100, m21: 'Gemini 4 Neon' },
      { input: 34000, cacheRead: 0, output: 100, m21: 'Gemini 4 Neon' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.cacheMissStreak, 2);
      assert.equal(m.cacheMissTokens, 66000);
    }
  );

  // Case B: Cache hit resets streak; single model switch gives streak 1 (below >=2 threshold)
  withTempConvDb(
    [
      { input: 30000, cacheRead: 0, output: 100, m21: 'Gemini 4 Neon' },
      { input: 2000, cacheRead: 30000, output: 100, m21: 'Gemini 4 Neon' },
      { input: 35000, cacheRead: 0, output: 100, m21: 'Gemini 4 Carbon' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.cacheMissStreak, 1);
      assert.equal(m.lastCacheColdReason, 'model_switch');
    }
  );

  // Case C: Two consecutive misses after model switch => streak 2 (triggers warning)
  withTempConvDb(
    [
      { input: 30000, cacheRead: 0, output: 100, m21: 'Gemini 4 Neon' },
      { input: 35000, cacheRead: 0, output: 100, m21: 'Gemini 4 Carbon' },
      { input: 36000, cacheRead: 0, output: 100, m21: 'Gemini 4 Carbon' },
    ],
    ({ convId, convDir, brainDir }) => {
      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.cacheMissStreak, 2);
      assert.equal(m.cacheMissTokens, 71000);
    }
  );
});

test('v1.3.0: telemetry extracts Top 3 post-checkpoint consumers with tool labels & turn indices', () => {
  assert.ok(estimateTokensCjk('你好世界') >= 4);
  withTempConvDb(
    [{ input: 5000, cacheRead: 45000, output: 500, m21: 'Gemini 4 Neon' }],
    ({ convId, convDir, brainDir }) => {
      const logsDir = join(brainDir, convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const lines = [
        // Pre-checkpoint giant step (must be excluded after CHECKPOINT)
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-19T01:00:00Z',
          content: 'X'.repeat(40000),
        }),
        JSON.stringify({
          step_index: 2,
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: '2026-12-19T01:05:00Z',
          content: 'Summary '.repeat(1000),
        }),
        JSON.stringify({
          step_index: 3,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-19T01:06:00Z',
          content: '<USER_REQUEST>\n' + '帮我分析源码问题。'.repeat(200) + '\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-19T01:06:10Z',
          thinking: '思考分析步骤 '.repeat(600),
          content: '简短回复',
          tool_calls: [{ name: 'read_file', args: { Path: '"/Users/wulp/demo/context_breakdown.go"' } }],
        }),
        JSON.stringify({
          step_index: 5,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-19T01:06:15Z',
          content: 'package proxy\n' + 'const line = 1234567890;\n'.repeat(1200),
        }),
      ];
      writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n', 'utf8');

      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.compacted, true);
      assert.equal(m.topConsumers.length, 3);
      // Pre-checkpoint step 1 & checkpoint step 2 must NOT appear
      assert.ok(m.topConsumers.every((x) => x.stepIndex >= 3));
      // Largest post-checkpoint step is step 5 (read_file · context_breakdown.go)
      assert.equal(m.topConsumers[0].stepIndex, 5);
      assert.equal(m.topConsumers[0].turnIndex, 1);
      assert.ok(m.topConsumers[0].label.includes('read_file'));
      assert.ok(m.topConsumers[0].label.includes('context_breakdown.go'));
      assert.equal(m.isRunning, false);
      assert.ok(m.lastActivityMs >= Date.parse('2026-12-19T01:06:15Z'));
    }
  );
});

test('v1.5.0: Context & Tokens Popover Quiet Precision, model-aware cache idle gates, jump & context-only /compact', async () => {
  const script = buildInjectedScript();
  assert.ok(script.includes("var VERSION = '1.5.1';"));
  // Syntax check
  new vm.Script(script);

  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const createdButtons = [];
  let popEl = null;
  let scrolledStep = null;
  const actionCalls = [];

  function makeEl(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      parentNode: null,
      isConnected: true,
      dataset: {},
      className: '',
      innerHTML: '',
      textContent: '',
      offsetWidth: 296,
      offsetHeight: 340,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      appendChild(c) {
        c.parentNode = this;
        this.children.push(c);
        return c;
      },
      insertBefore(c) {
        c.parentNode = this;
        this.children.unshift(c);
        return c;
      },
      insertAdjacentElement(_pos, c) {
        c.parentNode = this.parentNode;
        return c;
      },
      remove() {
        this.isConnected = false;
      },
      contains(t) {
        return t === this;
      },
      closest() {
        return null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getBoundingClientRect: () => ({ left: 120, right: 320, top: 420, bottom: 448, width: 800, height: 28 }),
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener() {},
      dispatch(type, ev = {}) {
        const fn = listeners.get(type);
        if (fn) fn({ stopPropagation() {}, preventDefault() {}, target: this, ...ev });
      },
    };
    return el;
  }

  const stepNode5 = makeEl('div');
  stepNode5.setAttribute('data-step-index', '5');
  stepNode5.scrollIntoView = () => {
    scrolledStep = 5;
  };

  const viewEl = makeEl('div');
  viewEl.__reactFiber$test = { memoizedProps: { conversationId: convId }, return: null };
  viewEl.querySelector = (sel) => (sel === '[data-step-index="5"]' ? stepNode5 : null);

  const footer = makeEl('div');
  footer.closest = (sel) => (sel === '[data-testid="conversation-view"]' ? viewEl : null);
  const trigger = makeEl('button');
  trigger.parentNode = footer;
  trigger.closest = (sel) => (sel === '.agy-composer-footer' ? footer : null);

  const documentMock = {
    head: makeEl('head'),
    body: makeEl('body'),
    getElementById: (id) => (id === 'agy-ctx-ring-pop' ? popEl : null),
    createElement(tag) {
      const el = makeEl(tag);
      if (tag === 'button') createdButtons.push(el);
      if (tag === 'div' && !popEl) {
        const origAppend = documentMock.body.appendChild.bind(documentMock.body);
        documentMock.body.appendChild = (c) => {
          if (c.id === 'agy-ctx-ring-pop') popEl = c;
          return origAppend(c);
        };
      }
      return el;
    },
    querySelector: (sel) => (sel === '[data-testid="conversation-view"]' ? viewEl : null),
    querySelectorAll: (sel) => (sel === '[data-testid="permissions-selector-trigger"]' ? [trigger] : []),
    addEventListener() {},
    removeEventListener() {},
  };

  const ctx = {
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      location: { pathname: `/c/${convId}` },
      addEventListener() {},
      removeEventListener() {},
      __agyCtxRingAction: (raw) => {
        const req = JSON.parse(raw);
        actionCalls.push(req);
        ctx.window.__agyCtxRing.onActionResult({ reqId: req.reqId, ok: true, via: 'rpc' });
      },
    },
    document: documentMock,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    Set, Map, WeakMap, Array, Object, Number, String, Boolean, Math, JSON, Date, Promise,
    setTimeout, clearTimeout, queueMicrotask,
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(script, ctx);

  const api = ctx.window.__agyCtxRing;
  const tokBtn = createdButtons.find((b) => b.getAttribute('data-panel') === 'tokens');
  const ctxBtn = createdButtons.find((b) => b.getAttribute('data-panel') === 'context');
  assert.ok(tokBtn, 'tokens button mounted');
  assert.ok(ctxBtn, 'context button mounted');
  ctxBtn.dispatch('click');

  // 1. Miss streak + Top 3 consumers: preserves cache-hit metric + frameless inline cue + 5px narrow dot
  api.update({
    conversationId: convId,
    totalTokens: 1500000,
    cumCachePct: 70,
    usedTokens: 120000,
    remainingTokens: 392000,
    limitTokens: 512000,
    usedPct: 23.4,
    tier: { id: 'ok', label: '正常' },
    model: 'Gemini 4 Neon',
    cacheMissStreak: 3,
    cacheMissTokens: 96000,
    isRunning: false,
    lastLlmActivityMs: Date.now(),
    lastActivityMs: Date.now(),
    topConsumers: [
      { stepIndex: 5, turnIndex: 1, kind: 'tool', label: 'read_file · context_breakdown.go', tokens: 7800 },
    ],
    breakdown: [],
  });
  assert.ok(!tokBtn.innerHTML.includes('acr-warn-pill'), 'no pill chrome on tokens bar');
  assert.ok(tokBtn.innerHTML.includes('acr-warn-inline'), 'tokens bar shows frameless inline cue');
  assert.ok(tokBtn.innerHTML.includes('data-kind="miss"'));
  assert.ok(tokBtn.innerHTML.includes('缓存 70%'), 'preserves cache-hit metric alongside warning');
  assert.ok(tokBtn.innerHTML.includes('连失×3'));
  assert.ok(ctxBtn.innerHTML.includes('acr-ctx-warn-dot'), 'context bar carries 5px narrow-pane dot');
  assert.ok(!ctxBtn.innerHTML.includes('acr-ctx-warn-chip'), 'no narrow-pane text chip');
  assert.ok(popEl.innerHTML.includes('连续 3 步未命中缓存'));
  assert.ok(!popEl.innerHTML.includes('⚠'), 'no warning emoji in Quiet Precision notice');
  assert.ok(popEl.innerHTML.includes('read_file · context_breakdown.go'));
  assert.ok(popEl.innerHTML.includes('立即压缩上下文 (/compact)'));

  // 2. Click one-click /compact inside Context popover -> triggers RPC
  const fakeCompactTarget = {
    closest: (sel) => (sel === '[data-acr-compact]' ? {} : null),
  };
  popEl.dispatch('click', { target: fakeCompactTarget });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(actionCalls.length, 1);
  assert.equal(actionCalls[0].action, 'compact');
  assert.equal(actionCalls[0].conversationId, convId);
  assert.ok(popEl.innerHTML.includes('已触发压缩 ✓'));

  // 3. Click delegated Top 3 jump button
  const fakeJumpTarget = {
    closest: (sel) =>
      sel === '[data-acr-jump-step]'
        ? { getAttribute: (k) => (k === 'data-acr-jump-step' ? '5' : '1') }
        : null,
  };
  popEl.dispatch('click', { target: fakeJumpTarget });
  assert.equal(scrolledStep, 5);

  // 4. Open Tokens popover during warning -> shows notice but NEVER renders /compact button
  tokBtn.dispatch('click');
  assert.ok(popEl.innerHTML.includes('Token 用量'));
  assert.ok(popEl.innerHTML.includes('连续 3 步未命中缓存'));
  assert.ok(!popEl.innerHTML.includes('data-acr-compact'), 'Tokens popover must never contain /compact button');
  assert.ok(!popEl.innerHTML.includes('立即压缩上下文'), 'Tokens popover must not render compact CTA');

  // 5. Low-watermark idle (usedPct < 35% / usedTokens < 150K) after 35m -> bar silent, Tokens popover shows quiet muted row
  api.update({
    conversationId: convId,
    totalTokens: 820000,
    cumCachePct: 82,
    usedTokens: 65000,
    remainingTokens: 447000,
    limitTokens: 512000,
    usedPct: 12.7,
    tier: { id: 'ok', label: '正常' },
    model: 'Gemini 4 Neon',
    cacheMissStreak: 0,
    cacheMissTokens: 0,
    isRunning: false,
    isPostCompactPending: false,
    lastLlmActivityMs: Date.now() - 35 * 60 * 1000,
    lastActivityMs: Date.now() - 35 * 60 * 1000,
    topConsumers: [],
    breakdown: [],
  });
  assert.ok(tokBtn.innerHTML.includes('缓存 82%'));
  assert.ok(!tokBtn.innerHTML.includes('acr-warn-inline'), 'low watermark stays silent on bottom bar');
  assert.ok(!ctxBtn.innerHTML.includes('acr-ctx-warn-dot'));
  assert.ok(!popEl.innerHTML.includes('acr-notice'), 'low watermark shows no alert banner');
  assert.ok(popEl.innerHTML.includes('acr-kv-muted'), 'low watermark shows quiet idle row in Tokens popover');
  assert.ok(popEl.innerHTML.includes('距上次请求'));
  assert.ok(popEl.innerHTML.includes('35 分钟'));

  // 6. High-watermark Gemini at 25m (<30m threshold) stays silent; at 35m triggers frameless inline cue + notice
  api.update({
    conversationId: convId,
    totalTokens: 1820000,
    cumCachePct: 88,
    usedTokens: 210000,
    remainingTokens: 302000,
    limitTokens: 512000,
    usedPct: 41.0,
    tier: { id: 'ok', label: '正常' },
    model: 'Gemini 4 Neon',
    cacheMissStreak: 0,
    isRunning: false,
    lastLlmActivityMs: Date.now() - 25 * 60 * 1000,
    topConsumers: [],
    breakdown: [],
  });
  assert.ok(!tokBtn.innerHTML.includes('acr-warn-inline'), 'Gemini at 25m must not warn before 30m');

  api.update({
    conversationId: convId,
    totalTokens: 1820000,
    cumCachePct: 88,
    usedTokens: 210000,
    remainingTokens: 302000,
    limitTokens: 512000,
    usedPct: 41.0,
    tier: { id: 'ok', label: '正常' },
    model: 'Gemini 4 Neon',
    cacheMissStreak: 0,
    isRunning: false,
    lastLlmActivityMs: Date.now() - 35 * 60 * 1000,
    topConsumers: [],
    breakdown: [],
  });
  assert.ok(tokBtn.innerHTML.includes('缓存 88%'), 'preserves cache hit during idle warning');
  assert.ok(tokBtn.innerHTML.includes('data-kind="idle"'));
  assert.ok(tokBtn.innerHTML.includes('冷 35m'));
  assert.ok(ctxBtn.innerHTML.includes('acr-ctx-warn-dot'));
  assert.ok(popEl.innerHTML.includes('已闲置 35 分钟（Gemini 拐点 30m）'));
  assert.ok(!popEl.innerHTML.includes('❄'), 'no snowflake emoji in Quiet Precision notice');
  assert.ok(!popEl.innerHTML.includes('data-acr-compact'), 'Tokens popover still has no /compact button');

  // 7. Model-specific thresholds at high watermark: Claude triggers at 6m (5m), GPT triggers at 12m (10m)
  api.update({
    conversationId: convId,
    totalTokens: 1820000,
    cumCachePct: 91,
    usedTokens: 200000,
    remainingTokens: 312000,
    limitTokens: 512000,
    usedPct: 39.1,
    tier: { id: 'ok', label: '正常' },
    model: 'Claude Opus 5.5 (High)',
    cacheMissStreak: 0,
    isRunning: false,
    lastLlmActivityMs: Date.now() - 6 * 60 * 1000,
    topConsumers: [],
    breakdown: [],
  });
  assert.ok(tokBtn.innerHTML.includes('冷 6m'));
  assert.ok(popEl.innerHTML.includes('Claude 拐点 5m'));

  api.update({
    conversationId: convId,
    totalTokens: 1820000,
    cumCachePct: 86,
    usedTokens: 200000,
    remainingTokens: 312000,
    limitTokens: 512000,
    usedPct: 39.1,
    tier: { id: 'ok', label: '正常' },
    model: 'GPT-5.2',
    cacheMissStreak: 0,
    isRunning: false,
    lastLlmActivityMs: Date.now() - 12 * 60 * 1000,
    topConsumers: [],
    breakdown: [],
  });
  assert.ok(tokBtn.innerHTML.includes('冷 12m'));
  assert.ok(popEl.innerHTML.includes('GPT 拐点 10m'));

  // 8. Post-compact pending suppresses idle warning even at high idle duration
  api.update({
    conversationId: convId,
    totalTokens: 1820000,
    cumCachePct: 86,
    usedTokens: 200000,
    remainingTokens: 312000,
    limitTokens: 512000,
    usedPct: 39.1,
    tier: { id: 'ok', label: '正常' },
    model: 'Claude Opus 5.5 (High)',
    cacheMissStreak: 0,
    isRunning: false,
    isPostCompactPending: true,
    lastLlmActivityMs: Date.now() - 40 * 60 * 1000,
    topConsumers: [],
    breakdown: [],
  });
  assert.ok(!tokBtn.innerHTML.includes('acr-warn-inline'), 'post-compact pending suppresses idle warning');
  assert.ok(!popEl.innerHTML.includes('acr-notice'));
  assert.ok(!popEl.innerHTML.includes('acr-kv-muted'));

  // 9. Fresh normal state restores clean Tokens bar and hides warning/muted row
  api.update({
    conversationId: convId,
    totalTokens: 820000,
    cumCachePct: 82,
    usedTokens: 65000,
    remainingTokens: 447000,
    limitTokens: 512000,
    usedPct: 12.7,
    tier: { id: 'ok', label: '正常' },
    model: 'Gemini 4 Neon',
    cacheMissStreak: 0,
    cacheMissTokens: 0,
    isRunning: false,
    isPostCompactPending: false,
    lastLlmActivityMs: Date.now(),
    topConsumers: [],
    breakdown: [],
  });
  assert.ok(tokBtn.innerHTML.includes('缓存 82%'));
  assert.ok(!tokBtn.innerHTML.includes('acr-warn-inline'));
  assert.ok(!ctxBtn.innerHTML.includes('acr-ctx-warn-dot'));
  assert.ok(!popEl.innerHTML.includes('acr-notice'));
  assert.ok(!popEl.innerHTML.includes('acr-kv-muted'));
  assert.ok(!popEl.innerHTML.includes('data-acr-compact'));
});

test('v1.4.0: Windows 11 DevToolsActivePort discovery, BOM parsing, URL matcher & WS host normalization', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-win-cdp-'));
  try {
    const roaming = join(dir, 'AppData', 'Roaming');
    const local = join(dir, 'AppData', 'Local');
    mkdirSync(join(roaming, 'Antigravity - Insiders'), { recursive: true });
    mkdirSync(join(local, 'Antigravity', 'User Data'), { recursive: true });

    const candidates = getDevToolsPortCandidates({
      platform: 'win32',
      home: dir,
      env: {
        APPDATA: roaming,
        LOCALAPPDATA: local,
        AGY_CTX_RING_DEVTOOLS_PORT_FILE: join(dir, 'custom', 'DevToolsActivePort'),
      },
      scanDisk: true,
    });
    assert.ok(candidates[0].endsWith(join('custom', 'DevToolsActivePort')));
    assert.ok(candidates.some((p) => p.includes(join('Roaming', 'Antigravity', 'DevToolsActivePort'))));
    assert.ok(candidates.some((p) => p.includes(join('Local', 'Antigravity', 'User Data', 'DevToolsActivePort'))));
    assert.ok(candidates.some((p) => p.includes(join('Antigravity - Insiders', 'DevToolsActivePort'))));
    assert.ok(candidates.some((p) => p.includes(join('Google', 'Antigravity', 'DevToolsActivePort'))));

    // UTF-8 BOM + CRLF DevToolsActivePort file
    const bomPortFile = join(local, 'Antigravity', 'DevToolsActivePort');
    writeFileSync(bomPortFile, '\uFEFF54321\r\n/devtools/browser/test-id\r\n', 'utf8');
    assert.equal(readActivePortFromFile(bomPortFile), 54321);

    // Target URL allowlist / denylist
    assert.equal(isSupportedTargetUrl('http://127.0.0.1:41234/c/abc'), true);
    assert.equal(isSupportedTargetUrl('https://[::1]:41234/'), true);
    assert.equal(isSupportedTargetUrl('vscode-file://vscode-app/c:/antigravity/workbench.html'), true);
    assert.equal(isSupportedTargetUrl('file:///C:/Users/demo/AppData/Local/Programs/Antigravity/index.html'), true);
    assert.equal(isSupportedTargetUrl('data:text/html,<html></html>'), false);
    assert.equal(isSupportedTargetUrl('devtools://devtools/bundled/inspector.html'), false);
    assert.equal(isSupportedTargetUrl('chrome-extension://abcdef/popup.html'), false);
    assert.equal(isSupportedTargetUrl('https://github.com/XMT-CN/agy-ctx-ring'), false);

    // Normalize localhost -> 127.0.0.1 / [::1]
    assert.equal(
      normalizeLoopbackWsUrl('ws://localhost:9222/devtools/page/1', '127.0.0.1'),
      'ws://127.0.0.1:9222/devtools/page/1'
    );
    assert.equal(
      normalizeLoopbackWsUrl('ws://localhost:9222/devtools/page/1', '::1'),
      'ws://[::1]:9222/devtools/page/1'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.4.0: LoopbackWebSocket handles large payloads, fragmentation, ping/pong & rejects non-loopback', async () => {
  assert.throws(() => new LoopbackWebSocket('ws://example.com:8080/ws'), /Refusing non-loopback/);

  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const makeServerFrame = (opcode, buf, fin = true) => {
    const len = buf.length;
    let hdr;
    if (len < 126) {
      hdr = Buffer.from([(fin ? 0x80 : 0x00) | opcode, len]);
    } else if (len < 65536) {
      hdr = Buffer.alloc(4);
      hdr[0] = (fin ? 0x80 : 0x00) | opcode;
      hdr[1] = 126;
      hdr.writeUInt16BE(len, 2);
    } else {
      hdr = Buffer.alloc(10);
      hdr[0] = (fin ? 0x80 : 0x00) | opcode;
      hdr[1] = 127;
      hdr.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([hdr, buf]);
  };

  let gotPong = false;
  let serverReceivedBigLen = 0;

  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    // Send fragmented welcome + ping immediately
    socket.write(makeServerFrame(0x1, Buffer.from('frag-'), false));
    socket.write(makeServerFrame(0x0, Buffer.from('ok'), true));
    socket.write(makeServerFrame(0x9, Buffer.from('hi'), true));

    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      while (rx.length >= 2) {
        const op = rx[0] & 0x0f;
        const masked = (rx[1] & 0x80) !== 0;
        let len = rx[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (rx.length < 4) return;
          len = rx.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (rx.length < 10) return;
          len = Number(rx.readBigUInt64BE(2));
          off = 10;
        }
        const maskOff = off;
        if (masked) off += 4;
        if (rx.length < off + len) return;
        const payload = Buffer.from(rx.subarray(off, off + len));
        if (masked) {
          const m = rx.subarray(maskOff, maskOff + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
        }
        rx = rx.subarray(off + len);
        if (op === 0x0a && payload.toString('utf8') === 'hi') {
          gotPong = true;
        } else if (op === 0x1) {
          serverReceivedBigLen = payload.length;
          socket.write(makeServerFrame(0x1, Buffer.from(`echo:${payload.length}`), true));
        } else if (op === 0x8) {
          socket.end();
        }
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const messages = [];
    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });
    const ws = new LoopbackWebSocket(`ws://127.0.0.1:${port}/devtools/page/test`, { timeoutMs: 2000 });
    ws.addEventListener('message', (ev) => {
      messages.push(ev.data);
      if (messages.length === 2) resolveDone();
    });
    await new Promise((resolvePromise, rejectPromise) => {
      ws.addEventListener('open', resolvePromise);
      ws.addEventListener('error', rejectPromise);
    });

    const bigPayload = 'A'.repeat(70000);
    ws.send(bigPayload);
    await donePromise;

    assert.equal(messages[0], 'frag-ok');
    assert.equal(messages[1], 'echo:70000');
    assert.equal(serverReceivedBigLen, 70000);
    assert.equal(gotPong, true);
    ws.close();
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('v1.4.0: Windows transcript CRLF & backslash paths + pure-ASCII PowerShell scripts', () => {
  withTempConvDb(
    [{ input: 4000, cacheRead: 20000, output: 300, m21: 'Gemini 4 Neon' }],
    ({ convId, convDir, brainDir }) => {
      const logsDir = join(brainDir, convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const lines = [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-19T02:00:00Z',
          content: '<USER_REQUEST>Check Windows path</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-19T02:00:05Z',
          content: 'ok',
          tool_calls: [{ name: 'read_file', args: { Path: '"C:\\Users\\demo\\project\\win_handler.ts"' } }],
        }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-19T02:00:08Z',
          content: 'export const win = true;\r\n'.repeat(400),
        }),
      ];
      writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\r\n') + '\r\n', 'utf8');

      const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
      assert.equal(m.topConsumers.length, 1);
      assert.ok(m.topConsumers[0].label.includes('read_file'));
      assert.ok(m.topConsumers[0].label.includes('win_handler.ts'));
      assert.ok(!m.topConsumers[0].label.includes('C:\\Users'));
    }
  );

  // Ensure all PowerShell scripts are pure ASCII (prevents CP936/GBK encoding issues in Win11 PS 5.1)
  for (const scriptName of ['install.ps1', 'doctor.ps1', 'uninstall.ps1']) {
    const content = readFileSync(
      new URL(`../scripts/${scriptName}`, import.meta.url),
      'utf8'
    );
    assert.equal(
      /[^\x00-\x7f]/.test(content),
      false,
      `${scriptName} must be pure ASCII for Windows PowerShell 5.1 compatibility`
    );
  }
});

test('v1.5.0: getCacheIdlePolicy, lastLlmActivityMs via repeated m[20] last_step_index, and model-aware computeMetricsSig', () => {
  assert.deepEqual(CACHE_IDLE_THRESHOLDS, { claude: 5, gpt: 10, gemini: 30, default: 30 });
  assert.deepEqual(CACHE_WARN_GATES, { minUsedPct: 35, minUsedTokens: 150000 });
  assert.deepEqual(getCacheIdlePolicy('Claude Opus 5.5 (High)'), { family: 'claude', label: 'Claude', idleMin: 5 });
  assert.deepEqual(getCacheIdlePolicy('claude-sonnet-4-6'), { family: 'claude', label: 'Claude', idleMin: 5 });
  assert.deepEqual(getCacheIdlePolicy('GPT-5.2'), { family: 'gpt', label: 'GPT', idleMin: 10 });
  assert.deepEqual(getCacheIdlePolicy('o3-pro'), { family: 'gpt', label: 'GPT', idleMin: 10 });
  assert.deepEqual(getCacheIdlePolicy('Gemini 4 Neon (High)'), { family: 'gemini', label: 'Gemini', idleMin: 30 });
  assert.deepEqual(getCacheIdlePolicy(''), { family: 'gemini', label: 'Gemini', idleMin: 30 });

  // Verify repeated m[20] KV extraction maps last_step_index -> steps[idx + 1] end time,
  // ignoring a much later local tool step timestamp.
  const root = mkdtempSync(join(tmpdir(), 'acr-llm-ts-'));
  const convDir = join(root, 'conversations');
  const brainDir = join(root, 'brain');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  const convId = '99999999-2222-3333-4444-555555555555';
  const dbPath = join(convDir, `${convId}.db`);

  const llmEndSec = 1797900000;
  const laterToolSec = llmEndSec + 1800; // +30 minutes later local step

  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    encodeGenMetadata({
      input: 4000,
      cacheRead: 196000,
      output: 300,
      m19: 'claude-opus-5-5-high',
      m21: 'Claude Opus 5.5 (High)',
      kv: [
        ['model_enum', 'MODEL_CLAUDE'],
        ['last_step_index', '4'],
        ['trajectory_id', 'traj-tail-should-not-overwrite'],
      ],
    })
  );
  const stStmt = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
  stStmt.run(4, 14, encodeStepMeta({ startSec: llmEndSec - 10, endSec: llmEndSec - 8 }));
  stStmt.run(5, 15, encodeStepMeta({ startSec: llmEndSec - 7, endSec: llmEndSec }));
  // Later aborted/unbilled planner step without gen_metadata + later local tool step
  stStmt.run(6, 15, encodeStepMeta({ startSec: llmEndSec + 600, endSec: llmEndSec + 605 }));
  stStmt.run(7, 132, encodeStepMeta({ startSec: laterToolSec - 2, endSec: laterToolSec }));
  db.close();

  try {
    const m = readConversationMetrics(convId, { conversationsDir: convDir, brainDir });
    assert.equal(m.lastLlmActivityMs, llmEndSec * 1000);
    assert.equal(m.lastActivityMs, laterToolSec * 1000);
    assert.equal(m.cacheIdleThresholdMin, 5);
    assert.equal(m.cacheModelLabel, 'Claude');
    assert.equal(m.isPostCompactPending, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // computeMetricsSig uses model-specific threshold and respects isPostCompactPending
  const now = Date.now();
  const baseSigObj = {
    conversationId: 'c1', usedTokens: 200000, limitTokens: 512000, model: 'Claude Opus 5.5',
    turns: 3, steps: 8, modelTimeSec: 20, toolTimeSec: 4, decodeTps: 120, sessionDecodeTps: 120,
    distinctModelCount: 1, totalTokens: 500000, lastCacheTokens: 180000, cumCacheTokens: 400000,
    requestCount: 5, breakdown: [], isRunning: false, isPostCompactPending: false,
    cacheIdleThresholdMin: 5,
  };
  const sigFresh = computeMetricsSig({ ...baseSigObj, lastLlmActivityMs: now - 2 * 60 * 1000 });
  const sigClaude6m = computeMetricsSig({ ...baseSigObj, lastLlmActivityMs: now - 6 * 60 * 1000 });
  const sigPostCompact = computeMetricsSig({ ...baseSigObj, isPostCompactPending: true, lastLlmActivityMs: now - 6 * 60 * 1000 });
  const sigGemini6m = computeMetricsSig({ ...baseSigObj, model: 'Gemini 4 Neon', cacheIdleThresholdMin: 30, lastLlmActivityMs: now - 6 * 60 * 1000 });
  const sigGemini2m = computeMetricsSig({ ...baseSigObj, model: 'Gemini 4 Neon', cacheIdleThresholdMin: 30, lastLlmActivityMs: now - 2 * 60 * 1000 });
  assert.notEqual(sigFresh, sigClaude6m, 'Claude idle crossing 5m updates signature');
  assert.notEqual(sigClaude6m, sigPostCompact, 'isPostCompactPending updates signature');
  assert.equal(sigGemini2m, sigGemini6m, 'Gemini idle below 30m keeps signature stable');
});

test('v1.5.1: sendCompactCommand deterministic X-Client-Message-Id & no retry on RPC timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ls-v151-'));
  const seenSendHeaders = [];
  let hangSend = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.endsWith('/GetCascadeModelConfigData')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ clientModelConfigs: [{ modelOrAlias: { model: 'M318' } }] }));
        return;
      }
      if (req.url.endsWith('/GetSlashCommands')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          commands: [{ info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM', icon: 'collapse_all' } }],
        }));
        return;
      }
      if (req.url.endsWith('/SendUserCascadeMessage')) {
        seenSendHeaders.push(req.headers['x-client-message-id']);
        if (hangSend) {
          // Intentionally exceed client timeout to verify zero retry on non-idempotent mutation.
          setTimeout(() => {
            try {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end('{}');
            } catch {}
          }, 400);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    writeFileSync(
      join(dir, 'hub_active.json'),
      JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'tok-v151', subclientType: 'hub' })
    );
    clearDiscoveryCache();

    const okRes = await sendCompactCommand('conv-v151', {
      daemonDirs: [dir],
      reqId: 'act-42-999',
      checkPid: () => true,
    });
    assert.equal(okRes.ok, true);
    assert.equal(seenSendHeaders.length, 1);
    assert.equal(seenSendHeaders[0], 'acr-act-42-999');

    // Timeout case: must return rpc_timeout and MUST NOT send a second request
    hangSend = true;
    const timeoutRes = await sendCompactCommand('conv-v151', {
      daemonDirs: [dir],
      reqId: 'act-43-1000',
      timeoutMs: 120,
      checkPid: () => true,
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.error, 'rpc_timeout');
    assert.equal(seenSendHeaders.length, 2, 'SendUserCascadeMessage must never retry on timeout');
    assert.equal(seenSendHeaders[1], 'acr-act-43-1000');
  } finally {
    clearDiscoveryCache();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.5.1: createSingleInstanceGuard detects newer instance takeover and POSIX orphan ppid=1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-lock-v151-'));
  const lockFile = join(dir, 'sidecar.lock.json');
  try {
    let supersededReason = '';
    const guardA = createSingleInstanceGuard({
      lockFile,
      pid: 10001,
      ppid: 5000,
      platform: 'darwin',
      pollMs: 0,
      getCurrentPpid: () => 5000,
      checkPid: (p) => p === 10001 || p === 10002,
      onSuperseded: (reason) => {
        supersededReason = reason;
      },
    });
    assert.equal(guardA.isOwner(), true);
    assert.equal(guardA.check().ok, true);

    // Newer instance B starts and claims the same lock file
    const guardB = createSingleInstanceGuard({
      lockFile,
      pid: 10002,
      ppid: 5001,
      platform: 'darwin',
      pollMs: 0,
      getCurrentPpid: () => 5001,
      checkPid: (p) => p === 10001 || p === 10002,
    });

    const resA = guardA.check();
    assert.equal(resA.ok, false);
    assert.equal(resA.reason, 'superseded_by_newer_instance');
    assert.equal(supersededReason, 'superseded_by_newer_instance');
    assert.equal(guardA.isOwner(), false);

    // Releasing superseded guardA must NOT delete guardB's lock file
    guardA.release();
    const lockAfter = JSON.parse(readFileSync(lockFile, 'utf8'));
    assert.equal(lockAfter.pid, 10002);
    assert.equal(lockAfter.instanceId, guardB.instanceId);
    guardB.release();

    // POSIX orphan detection (initial ppid > 1, later reparented to 1)
    let curPpid = 7777;
    let orphanReason = '';
    const guardOrphan = createSingleInstanceGuard({
      lockFile,
      pid: 10003,
      ppid: 7777,
      platform: 'darwin',
      pollMs: 0,
      getCurrentPpid: () => curPpid,
      checkPid: () => true,
      onSuperseded: (reason) => {
        orphanReason = reason;
      },
    });
    assert.equal(guardOrphan.check().ok, true);
    curPpid = 1;
    const orphanRes = guardOrphan.check();
    assert.equal(orphanRes.ok, false);
    assert.equal(orphanRes.reason, 'orphan_ppid_1');
    assert.equal(orphanReason, 'orphan_ppid_1');
    guardOrphan.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.5.1: compact button anti-duplicate guards (running disabled, no DOM fallback on timeout, single-insert Lexical)', async () => {
  const convId = 'eeeeeeee-ffff-4000-8000-111111111111';
  const script = buildInjectedScript();

  function makeEl(tag = 'div') {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      innerHTML: '',
      textContent: '',
      value: '',
      title: '',
      style: {},
      children: [],
      parentNode: null,
      isConnected: true,
      dataset: {},
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: (ev, fn) => {
        const list = listeners.get(ev);
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      dispatchEvent: (evObj) => {
        const list = listeners.get(evObj?.type) || [];
        for (const fn of list) fn(evObj);
        return true;
      },
      appendChild: (child) => {
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      insertBefore: (child) => {
        child.parentNode = el;
        el.children.unshift(child);
        return child;
      },
      insertAdjacentElement: (_pos, child) => {
        child.parentNode = el.parentNode;
        return child;
      },
      remove: () => {
        el.isConnected = false;
      },
      contains: (other) => other === el || el.children.includes(other),
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 400, right: 500, top: 600, bottom: 628, width: 900, height: 28 }),
      checkVisibility: () => true,
      focus: () => {},
      offsetWidth: 292,
      offsetHeight: 240,
      get nextElementSibling() {
        return null;
      },
      get firstChild() {
        return el.children[0] || null;
      },
      _trigger: (ev, eventObj = {}) => {
        const list = listeners.get(ev) || [];
        for (const fn of list) fn(eventObj);
      },
    };
    return el;
  }

  let execCalls = [];
  let pasteCalls = [];
  let keydownCalls = [];
  const editor = makeEl('div');
  editor.setAttribute('data-lexical-editor', 'true');
  editor.addEventListener('paste', (ev) => pasteCalls.push(ev));
  editor.addEventListener('keydown', (ev) => keydownCalls.push(ev));

  const composerRoot = makeEl('div');
  composerRoot.querySelector = (sel) => (sel.includes('data-lexical-editor') ? editor : null);

  const viewEl = makeEl('div');
  viewEl.__reactFiber$test = { memoizedProps: { conversationId: convId }, return: null };

  const footerEl = makeEl('div');
  footerEl.closest = (sel) => {
    if (sel.includes('conversation-view')) return viewEl;
    if (sel.includes('agent-input-box') || sel.includes('chat-composer')) return composerRoot;
    return null;
  };
  const triggerEl = makeEl('button');
  triggerEl.parentNode = footerEl;
  triggerEl.closest = (sel) => (sel === '.agy-composer-footer' ? footerEl : null);

  const head = makeEl('head');
  const body = makeEl('body');
  const byId = new Map();
  body.appendChild = (child) => {
    child.parentNode = body;
    body.children.push(child);
    if (child.id) byId.set(child.id, child);
    return child;
  };
  head.appendChild = (child) => {
    child.parentNode = head;
    head.children.push(child);
    if (child.id) byId.set(child.id, child);
    return child;
  };

  const sentHostActions = [];
  let nextHostReply = { ok: false, error: 'rpc_timeout' };

  const windowObj = {
    innerWidth: 1200,
    innerHeight: 800,
    location: { pathname: `/c/${convId}` },
    addEventListener: () => {},
    removeEventListener: () => {},
    getSelection: () => null,
    __agyCtxRingNotify: () => {},
    __agyCtxRingAction: (raw) => {
      const parsed = JSON.parse(raw);
      sentHostActions.push(parsed);
      queueMicrotask(() => {
        windowObj.__agyCtxRing.onActionResult({ reqId: parsed.reqId, ...nextHostReply });
      });
    },
  };

  const documentObj = {
    head,
    body,
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => makeEl(tag),
    execCommand: (cmd, _ui, val) => {
      execCalls.push({ cmd, val });
      // Simulate Lexical: returns false and leaves DOM textContent empty synchronously!
      return false;
    },
    querySelector: (sel) => {
      if (sel.includes('agent-input-box')) return composerRoot;
      if (sel.includes('conversation-view')) return viewEl;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes('permissions-selector-trigger')) return [triggerEl];
      return [];
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }
  class FakeDataTransfer {
    constructor() { this.map = new Map(); }
    setData(k, v) { this.map.set(k, v); }
  }
  class FakeClipboardEvent {
    constructor(type, init) { this.type = type; this.clipboardData = init?.clipboardData; }
  }
  class FakeKeyboardEvent {
    constructor(type, init) { this.type = type; Object.assign(this, init || {}); }
  }

  const sandbox = {
    window: windowObj,
    document: documentObj,
    MutationObserver: FakeMutationObserver,
    DataTransfer: FakeDataTransfer,
    ClipboardEvent: FakeClipboardEvent,
    KeyboardEvent: FakeKeyboardEvent,
    Event: class { constructor(type) { this.type = type; } },
    setTimeout,
    clearTimeout,
    queueMicrotask,
    Promise,
    Set,
    Map,
    WeakMap,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Infinity,
  };
  vm.runInNewContext(script, sandbox);

  const api = windowObj.__agyCtxRing;
  const popEl = byId.get('agy-ctx-ring-pop');
  const barEl = triggerEl.parentNode ? null : null;
  // Find context button via triggerEl insertAdjacentElement capture
  let mountedBar = null;
  const origInsert = triggerEl.insertAdjacentElement;
  void origInsert;
  void barEl;

  // Open context popover by re-capturing bar from document createElement? Better: expose via triggerEl click
  // Re-run cleanly with bar capture:
  // Actually pane.barEl was passed to triggerEl.insertAdjacentElement('beforebegin', bar) — let's query buttons directly:
  // Re-instantiate with bar capture helper below
  assert.ok(api && api.version === '1.5.1');

  // Helper to open context popover via a fresh mounted bar
  const createdBars = [];
  const origCreate = documentObj.createElement;
  documentObj.createElement = (tag) => {
    const el = origCreate(tag);
    if (tag === 'div') createdBars.push(el);
    return el;
  };
  api.unmount();
  vm.runInNewContext(script, sandbox);
  const api2 = windowObj.__agyCtxRing;
  const pop2 = byId.get('agy-ctx-ring-pop');
  const bar2 = createdBars.find((d) => d.className === 'agy-ctx-ring-bar');
  const ctxBtn = bar2.children[2];
  ctxBtn._trigger('click', { stopPropagation: () => {} });

  // 1. When conversation is running, compact button is disabled and clicking does NOT dispatch host action
  api2.update({
    conversationId: convId,
    usedTokens: 200000,
    remainingTokens: 312000,
    limitTokens: 512000,
    usedPct: 39.1,
    isRunning: true,
    model: 'Gemini 4 Carbon',
    breakdown: [],
  });
  assert.ok(pop2.innerHTML.includes('disabled'), 'running conversation disables compact button');
  assert.ok(pop2.innerHTML.includes('运行中，稍后可压缩'));
  pop2._trigger('click', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: { closest: (s) => (s === '[data-acr-compact]' ? {} : null) },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentHostActions.length, 0, 'clicking compact while running must not fire host action');

  // 2. Idle conversation + host returns rpc_timeout -> MUST NOT run DOM fallback (zero execCommand / paste)
  api2.update({
    conversationId: convId,
    usedTokens: 200000,
    remainingTokens: 312000,
    limitTokens: 512000,
    usedPct: 39.1,
    isRunning: false,
    model: 'Gemini 4 Carbon',
    breakdown: [],
  });
  nextHostReply = { ok: false, error: 'rpc_timeout' };
  pop2._trigger('click', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: { closest: (s) => (s === '[data-acr-compact]' ? {} : null) },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentHostActions.length, 1);
  assert.equal(execCalls.length, 0, 'rpc_timeout must NEVER trigger DOM fallback');
  assert.equal(pasteCalls.length, 0, 'rpc_timeout must NEVER dispatch paste');

  // 3. Draft protection: language_server_not_found when user already typed text -> MUST NOT overwrite/append
  editor.textContent = 'user draft text';
  nextHostReply = { ok: false, error: 'language_server_not_found' };
  pop2._trigger('click', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: { closest: (s) => (s === '[data-acr-compact]' ? {} : null) },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentHostActions.length, 2);
  assert.equal(execCalls.length, 0, 'DOM fallback must not touch non-empty composer draft');
  assert.equal(pasteCalls.length, 0);

  // 4. Empty composer + language_server_not_found -> single-channel execCommand ONLY, NEVER double-paste '/compact/compact'
  editor.textContent = '';
  pop2._trigger('click', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: { closest: (s) => (s === '[data-acr-compact]' ? {} : null) },
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sentHostActions.length, 3);
  assert.equal(execCalls.length, 1, 'Lexical fallback inserts /compact exactly once');
  assert.equal(execCalls[0].val, '/compact');
  assert.equal(pasteCalls.length, 0, 'MUST NOT dispatch duplicate paste after execCommand');
  assert.equal(keydownCalls.length, 1, 'sends exactly one Enter keydown');

  api2.unmount();
});
