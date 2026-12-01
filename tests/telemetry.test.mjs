import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';

import { computeMetricsSig } from '../sidecars/ctx_ring/cdp_injector.mjs';
import {
  DECODE_TPS_GATES,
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

function encodeGenMetadata({
  input = 1000,
  cacheRead = 0,
  output = 0,
  ttftSec = 1.0,
  streamingSec = null,
  m19 = '',
  m21 = '',
}) {
  const usage = Buffer.concat([
    encodeVarintField(2, input),
    encodeVarintField(3, output),
    encodeVarintField(5, cacheRead),
  ]);
  const meta = Buffer.concat([
    encodeBytesField(4, usage),
    ttftSec !== null ? encodeBytesField(11, encodeDuration(ttftSec)) : Buffer.alloc(0),
    streamingSec !== null ? encodeBytesField(12, encodeDuration(streamingSec)) : Buffer.alloc(0),
    m19 ? encodeBytesField(19, Buffer.from(m19, 'utf8')) : Buffer.alloc(0),
    m21 ? encodeBytesField(21, Buffer.from(m21, 'utf8')) : Buffer.alloc(0),
  ]);
  return encodeBytesField(1, meta);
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
