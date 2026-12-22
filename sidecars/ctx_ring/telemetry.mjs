/**
 * Read-only Antigravity telemetry reader for agy-ctx-ring.
 *
 * Reads ground-truth context usage, model display name, TTFT + streaming decode speed,
 * token totals, turns/steps, and wall-clock tool call duration from per-conversation
 * SQLite (`gen_metadata` + `steps`), and derives the 4-category breakdown (`^ 构成`)
 * from `transcript.jsonl`.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function resolveAgyRoot() {
  const envDir = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envDir) return resolve(envDir);
  return join(homedir(), '.gemini', 'antigravity');
}

const AGY_ROOT = resolveAgyRoot();
const CONVERSATIONS_DIR = join(AGY_ROOT, 'conversations');
const BRAIN_DIR = join(AGY_ROOT, 'brain');
const SUMMARIES_DB = join(AGY_ROOT, 'conversation_summaries.db');

function openReadOnlyDb(dbPath) {
  try {
    return new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  } catch (err) {
    if (err?.code === 'ERR_INVALID_ARG_VALUE' || err?.code === 'ERR_INVALID_ARG_TYPE') {
      return new DatabaseSync(dbPath, { readOnly: true });
    }
    throw err;
  }
}

export const ID_RE = /^[0-9a-f-]{8,}$/i;
const DEFAULT_LIMIT = 512000;
const CHARS_PER_TOKEN = 2.4;

const STEP_USER_INPUT = 14;
const STEP_PLANNER_RESPONSE = 15;
const STEP_CHECKPOINT = 23;
const STEP_TOOL_GENERIC = 132;

const TOP_WANT = new Set([1]);
const META_WANT = new Set([4, 9, 11, 12, 19, 20, 21]);
const META_REPEAT = new Set([20]);
const KV_WANT = new Set([1, 2]);
const USAGE_WANT = new Set([2, 3, 5, 9, 10]);
const CTX_PARENT_WANT = new Set([1, 10]);
const CTX_WANT = new Set([1, 3, 4]);
const DUR_WANT = new Set([1, 2]);
const STEP_TIME_WANT = new Set([1, 8, 32]);
const CP_TOP_WANT = new Set([30]);
const CP_BODY_WANT = new Set([5]);

export const CACHE_IDLE_THRESHOLDS = Object.freeze({
  claude: 5,
  gpt: 10,
  gemini: 30,
  default: 30,
});

export const CACHE_WARN_GATES = Object.freeze({
  minUsedPct: 35,
  minUsedTokens: 150000,
});

export function getCacheIdlePolicy(model) {
  const s = String(model || '').trim().toLowerCase();
  if (s.includes('claude')) {
    return { family: 'claude', label: 'Claude', idleMin: CACHE_IDLE_THRESHOLDS.claude };
  }
  if (s.includes('gpt') || s.includes('chatgpt') || /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/.test(s)) {
    return { family: 'gpt', label: 'GPT', idleMin: CACHE_IDLE_THRESHOLDS.gpt };
  }
  return { family: 'gemini', label: 'Gemini', idleMin: CACHE_IDLE_THRESHOLDS.gemini };
}

export const DECODE_TPS_GATES = Object.freeze({
  minTps: 5,
  maxTps: 1000,
  primaryMinStreamingSec: 0.8,
  primaryMinOutputTokens: 50,
  fallbackMinStreamingSec: 0.2,
  fallbackMinOutputTokens: 10,
});

const MODEL_PARENS_SUFFIX_RE = /\s*\([^)]*\)\s*$/;
const MODEL_TIER_SUFFIX_RE =
  /-(?:high-thinking|medium-thinking|xhigh|high|medium|low|minimal|lite|thinking|n|default|standard|base)$/;
const ORCHESTRATOR_M21_VARIANTS = Object.freeze({
  neon: 'gemini-pro-orchestrator-neon',
  carbon: 'gemini-pro-orchestrator',
  argon: 'gemini-pro-orchestrator-argon',
});

const dbCache = new Map();
const transcriptCache = new Map();
const summaryGraphCache = { sig: '', childrenByParent: new Map() };

/**
 * Fast wire-level protobuf field scanner that skips unneeded length-delimited blobs
 * (e.g. multi-megabyte prompt payloads) without allocating sub-buffers.
 */
export function readFields(buf, wantSet = null, repeatSet = null) {
  const out = Object.create(null);
  if (!buf || buf.length === 0) return out;
  let o = 0;
  const len = buf.length;

  const readVarint = () => {
    let v = 0n;
    let s = 0n;
    while (o < len) {
      const b = buf[o++];
      v |= BigInt(b & 0x7f) << s;
      if ((b & 0x80) === 0) {
        return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : Number(v);
      }
      s += 7n;
      if (s > 63n) break;
    }
    return 0;
  };

  while (o < len) {
    const tag = readVarint();
    const fn = Math.floor(tag / 8);
    const wire = tag & 7;
    if (fn <= 0) break;

    if (wire === 0) {
      const v = readVarint();
      if (!wantSet || wantSet.has(fn)) {
        if (repeatSet && repeatSet.has(fn)) {
          if (!Array.isArray(out[fn])) out[fn] = [];
          out[fn].push(v);
        } else {
          out[fn] = v;
        }
      }
    } else if (wire === 1) {
      if (o + 8 > len) break;
      o += 8;
    } else if (wire === 5) {
      if (o + 4 > len) break;
      o += 4;
    } else if (wire === 2) {
      const blen = readVarint();
      if (blen < 0 || o + blen > len) break;
      if (!wantSet || wantSet.has(fn)) {
        const sub = buf.subarray(o, o + blen);
        if (repeatSet && repeatSet.has(fn)) {
          if (!Array.isArray(out[fn])) out[fn] = [];
          out[fn].push(sub);
        } else {
          out[fn] = sub;
        }
      }
      o += blen;
    } else {
      break;
    }
  }
  return out;
}

function readAllFields(buf) {
  const out = [];
  if (!buf || buf.length === 0) return out;
  let o = 0;
  const len = buf.length;
  const readVarint = () => {
    let v = 0n;
    let s = 0n;
    while (o < len) {
      const b = buf[o++];
      v |= BigInt(b & 0x7f) << s;
      if ((b & 0x80) === 0) {
        return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : Number(v);
      }
      s += 7n;
      if (s > 63n) break;
    }
    return 0;
  };
  while (o < len) {
    const tag = readVarint();
    const fn = Math.floor(tag / 8);
    const wire = tag & 7;
    if (fn <= 0) break;
    if (wire === 0) {
      out.push([fn, 'v', readVarint()]);
    } else if (wire === 1) {
      if (o + 8 > len) break;
      o += 8;
    } else if (wire === 5) {
      if (o + 4 > len) break;
      o += 4;
    } else if (wire === 2) {
      const blen = readVarint();
      if (blen < 0 || o + blen > len) break;
      out.push([fn, 'b', buf.subarray(o, o + blen)]);
      o += blen;
    } else {
      break;
    }
  }
  return out;
}

export function decodeDuration(buf) {
  if (!buf || buf.length === 0) return null;
  const f = readFields(buf, DUR_WANT);
  const sec = Number(f[1] || 0);
  const nanos = Number(f[2] || 0);
  const total = sec + nanos / 1e9;
  return Number.isFinite(total) && total >= 0 ? total : null;
}

function decodeTimestamp(buf) {
  if (!buf || buf.length === 0) return null;
  const f = readFields(buf, DUR_WANT);
  const sec = Number(f[1] || 0);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const nanos = Number(f[2] || 0);
  return sec + nanos / 1e9;
}

function decodeUtf8(buf) {
  if (!buf || buf.length === 0) return '';
  try {
    return Buffer.from(buf).toString('utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Normalize a model family grouping key from protobuf m[19] (model ID) and m[21] (display name).
 * Aligns m19/m21 across missing-m19 rows while preserving distinct -tiered- billing keys.
 */
export function normalizeModelKey(m19, m21) {
  const raw19Raw = (typeof m19 === 'string' ? m19.trim() : decodeUtf8(m19)).toLowerCase();
  const raw19 = raw19Raw && raw19Raw !== 'unknown' ? raw19Raw : '';
  const raw21 = typeof m21 === 'string' ? m21.trim() : decodeUtf8(m21);

  if (
    raw19 === 'gemini-flash-worker-agy' ||
    (!raw19 && /gemini\s+4\s+hydrogen\s*\(orchestrator\)/i.test(raw21))
  ) {
    return 'gemini-flash-worker-agy';
  }
  if (!raw19 && raw21) {
    const orchMatch = raw21.match(/^orchestrator\s*\(\s*(neon|carbon|argon)\s*\)/i);
    if (orchMatch) {
      return ORCHESTRATOR_M21_VARIANTS[orchMatch[1].toLowerCase()];
    }
  }

  const candidate = raw19 || raw21.replace(MODEL_PARENS_SUFFIX_RE, '').trim();
  if (!candidate) return '';

  let key = candidate
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/(?<=\d)\.(?=\d)/g, '-');

  if (!key.includes('-tiered-')) {
    key = key.replace(MODEL_TIER_SUFFIX_RE, '');
  }
  return key;
}

function createTpsBucket() {
  return {
    cleanOut: 0,
    cleanStream: 0,
    fbOut: 0,
    fbStream: 0,
  };
}

function isFallbackDecodeSample(output, streaming) {
  if (!(output > 0 && streaming !== null && streaming > 0)) return false;
  if (streaming < DECODE_TPS_GATES.fallbackMinStreamingSec) return false;
  if (output < DECODE_TPS_GATES.fallbackMinOutputTokens) return false;
  const tps = output / streaming;
  return Number.isFinite(tps) && tps >= DECODE_TPS_GATES.minTps && tps <= DECODE_TPS_GATES.maxTps;
}

function addTpsSample(bucket, output, streaming, isPrimary) {
  bucket.fbOut += output;
  bucket.fbStream += streaming;
  if (isPrimary) {
    bucket.cleanOut += output;
    bucket.cleanStream += streaming;
  }
}

function resolveBucketTps(bucket) {
  if (!bucket) return null;
  if (bucket.cleanStream > 0 && bucket.cleanOut > 0) {
    return bucket.cleanOut / bucket.cleanStream;
  }
  if (bucket.fbStream > 0 && bucket.fbOut > 0) {
    return bucket.fbOut / bucket.fbStream;
  }
  return null;
}

function sumMergedIntervals(intervals) {
  if (!intervals || intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = intervals[0][0];
  let curEnd = intervals[0][1];
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

export function classifyTier(pct) {
  if (pct >= 85) {
    return { id: 'crit', label: '接近上限' };
  }
  if (pct >= 60) {
    return { id: 'warn', label: '占用偏高' };
  }
  return { id: 'ok', label: '正常' };
}

function statSafe(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function addChildEdge(childrenByParent, parentId, childId) {
  const p = typeof parentId === 'string' ? parentId.trim() : '';
  const c = typeof childId === 'string' ? childId.trim() : '';
  if (!p || !c || p === c || !ID_RE.test(p) || !ID_RE.test(c)) return;
  let set = childrenByParent.get(p);
  if (!set) {
    set = new Set();
    childrenByParent.set(p, set);
  }
  set.add(c);
}

function readChildrenGraphCached() {
  const st = statSafe(SUMMARIES_DB);
  if (!st) return new Map();
  const walSt = statSafe(`${SUMMARIES_DB}-wal`);
  const sig = `${st.mtimeMs}:${st.size}:${walSt ? `${walSt.mtimeMs}:${walSt.size}` : '0'}`;
  if (summaryGraphCache.sig === sig) {
    return summaryGraphCache.childrenByParent;
  }

  const childrenByParent = new Map();
  let db;
  try {
    db = openReadOnlyDb(SUMMARIES_DB);
    try {
      const rows = db
        .prepare(
          "SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''"
        )
        .all();
      for (const r of rows) {
        addChildEdge(childrenByParent, r.parent_conversation_id, r.conversation_id);
      }
    } catch {}
    try {
      const parentRows = db
        .prepare('SELECT conversation_id, parent_id FROM conversation_parents')
        .all();
      for (const r of parentRows) {
        addChildEdge(childrenByParent, r.parent_id, r.conversation_id);
      }
    } catch {}
    summaryGraphCache.sig = sig;
    summaryGraphCache.childrenByParent = childrenByParent;
  } catch {
    return summaryGraphCache.childrenByParent;
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return childrenByParent;
}

function getDescendantConversationIds(rootId) {
  if (!rootId || !ID_RE.test(rootId)) return [];
  const childrenByParent = readChildrenGraphCached();
  const visited = new Set([rootId]);
  const queue = [rootId];
  const descendants = [];

  while (queue.length > 0) {
    const cur = queue.shift();
    const children = childrenByParent.get(cur);
    if (!children) continue;
    for (const cid of children) {
      if (visited.has(cid)) continue;
      visited.add(cid);
      queue.push(cid);
      const st = statSafe(join(CONVERSATIONS_DIR, `${cid}.db`));
      if (st) {
        descendants.push({
          id: cid,
          birthtimeMs: Number.isFinite(st.birthtimeMs) ? st.birthtimeMs : Number.MAX_SAFE_INTEGER,
          mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : Number.MAX_SAFE_INTEGER,
        });
      }
    }
  }

  descendants.sort((a, b) => {
    if (a.birthtimeMs !== b.birthtimeMs) return a.birthtimeMs - b.birthtimeMs;
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    return a.id.localeCompare(b.id);
  });
  return descendants.map((d) => d.id);
}

export function listRecentConversations(limit = 10) {
  if (!existsSync(SUMMARIES_DB)) return [];
  let db;
  try {
    db = openReadOnlyDb(SUMMARIES_DB);
    const rows = db
      .prepare(
        `SELECT conversation_id, title, last_modified_time
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT ?`
      )
      .all(limit);
    return rows
      .filter((r) => ID_RE.test(r.conversation_id) && existsSync(join(CONVERSATIONS_DIR, `${r.conversation_id}.db`)))
      .map((r) => ({
        id: r.conversation_id,
        title: (r.title || '').trim() || r.conversation_id.slice(0, 8),
        lastModifiedTime: r.last_modified_time,
      }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function resolveConversationId(preferredId = '') {
  if (typeof preferredId === 'string' && ID_RE.test(preferredId.trim())) {
    const clean = preferredId.trim();
    if (existsSync(join(CONVERSATIONS_DIR, `${clean}.db`))) return clean;
  }

  const recent = listRecentConversations(1);
  if (recent.length > 0) return recent[0].id;

  try {
    const entries = readdirSync(CONVERSATIONS_DIR)
      .filter((n) => n.endsWith('.db'))
      .map((n) => {
        const id = n.slice(0, -3);
        const st = statSafe(join(CONVERSATIONS_DIR, n));
        return { id, mtimeMs: st ? st.mtimeMs : 0 };
      })
      .filter((e) => ID_RE.test(e.id))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (entries.length > 0) return entries[0].id;
  } catch {}
  return '';
}

function scaleBucketsToTotal(counts, targetTotal) {
  const safe = counts.map((v) => Math.max(0, Number(v) || 0));
  const rawSum = safe.reduce((acc, v) => acc + v, 0);
  if (targetTotal <= 0) return safe.map(() => 0);
  const goal = Math.round(targetTotal);
  if (rawSum <= 0) {
    const out = safe.map(() => 0);
    out[0] = goal;
    return out;
  }
  const scale = goal / rawSum;
  const scaled = safe.map((v) => Math.round(v * scale));
  let diff = goal - scaled.reduce((acc, v) => acc + v, 0);
  if (diff > 0) {
    let maxIdx = 0;
    for (let i = 1; i < scaled.length; i++) {
      if (scaled[i] > scaled[maxIdx]) maxIdx = i;
    }
    scaled[maxIdx] += diff;
  } else if (diff < 0) {
    let rem = -diff;
    const order = scaled.map((_, i) => i).sort((a, b) => scaled[b] - scaled[a]);
    for (const idx of order) {
      if (rem <= 0) break;
      const take = Math.min(rem, scaled[idx]);
      scaled[idx] -= take;
      rem -= take;
    }
  }
  return scaled;
}

function buildBreakdownItems(tokensArr, usedTokens) {
  const denom = usedTokens > 0 ? usedTokens : tokensArr.reduce((a, b) => a + b, 0);
  const toPct = (v) => (denom > 0 ? (v / denom) * 100 : 0);
  const defs = [
    ['system', '系统提示与规则'],
    ['injected', '子智能体与系统消息'],
    ['tools', '工具调用与输出'],
    ['model', '模型思考与回复'],
    ['user', '用户输入'],
  ];
  return defs.map(([key, label], i) => ({
    key,
    label,
    tokens: tokensArr[i] || 0,
    pct: toPct(tokensArr[i] || 0),
  }));
}

function decodeNativeBreakdown(ctx3Buf) {
  if (!ctx3Buf || ctx3Buf.length === 0) return null;
  const entries = readAllFields(ctx3Buf);
  let systemTok = 0;
  let injectedTok = 0;
  let toolsTok = 0;
  let modelTok = 0;
  let userTok = 0;
  let compacted = false;

  for (const [fn, wt, val] of entries) {
    if (fn !== 1 || wt !== 'b') continue;
    const subs = readAllFields(val);
    let secName = '';
    let typeId = 0;
    let secTok = 0;
    const childBufs = [];

    for (const [sf, swt, sv] of subs) {
      if (sf === 1 && swt === 'b') secName = decodeUtf8(sv);
      else if (sf === 2 && swt === 'v') typeId = Number(sv || 0);
      else if (sf === 4 && swt === 'v') secTok = Number(sv || 0);
      else if (sf === 5 && swt === 'b') childBufs.push(sv);
    }

    if (typeId === 7 || secName === 'Chat Messages') {
      let childrenSum = 0;
      for (const cb of childBufs) {
        const ch = readAllFields(cb);
        let label = '';
        let ctok = 0;
        for (const [cf, cwt, cv] of ch) {
          if (cf === 1 && cwt === 'b') label = decodeUtf8(cv);
          else if (cf === 3 && cwt === 'v') ctok = Number(cv || 0);
        }
        if (ctok <= 0) continue;
        childrenSum += ctok;
        const idxColon = label.indexOf(': ');
        const stepName = (idxColon >= 0 ? label.slice(idxColon + 2) : label).trim();
        if (stepName === 'USER_INPUT') {
          userTok += ctok;
        } else if (stepName === 'PLANNER_RESPONSE') {
          modelTok += ctok;
        } else if (
          stepName === 'SYSTEM_MESSAGE' ||
          stepName === 'CHECKPOINT' ||
          stepName === 'ERROR_MESSAGE' ||
          stepName === 'EPHEMERAL_MESSAGE'
        ) {
          injectedTok += ctok;
          if (stepName === 'CHECKPOINT') compacted = true;
        } else {
          toolsTok += ctok;
        }
      }
      if (secTok > childrenSum) {
        const rem = secTok - childrenSum;
        if (childrenSum > 0) toolsTok += rem;
        else injectedTok += rem;
      }
    } else {
      systemTok += secTok;
    }
  }

  const total = systemTok + injectedTok + toolsTok + modelTok + userTok;
  if (total <= 0) return null;
  return { total, systemTok, injectedTok, toolsTok, modelTok, userTok, compacted };
}

function formatNativeBreakdown(native, usedTokens) {
  const scaled = scaleBucketsToTotal(
    [native.systemTok, native.injectedTok, native.toolsTok, native.modelTok, native.userTok],
    usedTokens
  );
  return {
    compacted: Boolean(native.compacted),
    items: buildBreakdownItems(scaled, usedTokens),
  };
}

const TOP_CONSUMER_MIN_TOKENS = 300;
const TOP_CONSUMER_MAX_ITEMS = 3;
const RUNNING_STATUS_RE = /(?:RUNNING|PENDING|GENERATING|IN_PROGRESS|STREAMING|QUEUED)$/i;

export function estimateTokensCjk(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (
      (c >= 0x2e80 && c <= 0x9fff) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0x3040 && c <= 0x30ff) ||
      (c >= 0xac00 && c <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(other / 4 + cjk * 1.2));
}

function cleanUserRequestSnippet(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let s = raw;
  const reqMatch = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch) {
    s = reqMatch[1];
  } else {
    s = s
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ');
  }
  return s.replace(/\s+/g, ' ').trim();
}

function summarizeConsumerLabel(prefix, detail = '') {
  const d = String(detail || '').replace(/\s+/g, ' ').trim();
  const cleanPrefix = String(prefix || '').trim();
  if (!d) return cleanPrefix || '步骤';
  const chars = Array.from(d);
  const clipped = chars.length > 28 ? `${chars.slice(0, 27).join('')}…` : d;
  if (!cleanPrefix || cleanPrefix.toLowerCase() === clipped.toLowerCase()) {
    return clipped;
  }
  return `${cleanPrefix} · ${clipped}`;
}

function stripOuterQuotes(v) {
  const s = String(v == null ? '' : v).trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function extractToolCallLabel(tc) {
  if (!tc || typeof tc !== 'object') return { prefix: '工具输出', detail: '' };
  const name = String(tc.name || 'tool').trim();
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const pathRaw =
    args.Path ||
    args.TargetFile ||
    args.AbsolutePath ||
    args.DirectoryPath ||
    args.SearchPath ||
    args.ScriptPath ||
    '';
  if (pathRaw) {
    const cleanPath = stripOuterQuotes(pathRaw);
    const parts = cleanPath.split(/[\\/]/).filter(Boolean);
    return { prefix: name, detail: parts.length > 0 ? parts[parts.length - 1] : cleanPath };
  }
  const summaryRaw =
    args.toolSummary ||
    args.Query ||
    args.query ||
    args.CommandLine ||
    args.Description ||
    args.focus ||
    args.Role ||
    '';
  return { prefix: name, detail: stripOuterQuotes(summaryRaw) };
}

function inferGenericStepLabel(content) {
  const text = String(content || '').trim();
  const stripped = text.replace(/^Created At:[^\n]*\n?(?:Completed At:[^\n]*\n?)?/i, '').trim();
  if (/^Showing lines\s+\d+/i.test(stripped)) {
    return summarizeConsumerLabel('文件读取', stripped.split('\n')[0]);
  }
  if (/^Command exited with code/i.test(stripped)) {
    return summarizeConsumerLabel('终端输出', stripped.split('\n').slice(0, 2).join(' '));
  }
  return summarizeConsumerLabel('工具输出', stripped.slice(0, 60));
}

function finalizeTopConsumers(rawItems, estimatedActiveTotal, usedTokens) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const scale =
    usedTokens > 0 && estimatedActiveTotal > usedTokens && estimatedActiveTotal > 0
      ? usedTokens / estimatedActiveTotal
      : 1;
  const out = [];
  for (const it of rawItems) {
    const tok = Math.round(it.rawTokens * scale);
    if (tok < TOP_CONSUMER_MIN_TOKENS) continue;
    out.push({
      stepIndex: it.stepIndex,
      turnIndex: it.turnIndex,
      kind: it.kind,
      label: it.label,
      tokens: usedTokens > 0 ? Math.min(usedTokens, tok) : tok,
    });
  }
  out.sort((a, b) => {
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    return b.stepIndex - a.stepIndex;
  });
  return out.slice(0, TOP_CONSUMER_MAX_ITEMS);
}

export function readTranscriptBreakdown(conversationId, usedTokens, hints = {}, brainDir = BRAIN_DIR) {
  const empty = {
    compacted: false,
    items: buildBreakdownItems([usedTokens, 0, 0, 0, 0], usedTokens),
    topConsumers: [],
    lastStepAtMs: 0,
    lastStepRunning: false,
    lastStepIndex: -1,
  };

  if (!conversationId || !ID_RE.test(conversationId)) return empty;
  const logsDir = join(brainDir, conversationId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const logPath = existsSync(fullPath) ? fullPath : compactPath;
  const st = statSafe(logPath);
  if (!st) return empty;

  const cacheKey = `${logPath}:${st.mtimeMs}:${st.size}`;
  let parsed = transcriptCache.get(logPath);
  if (!parsed || parsed.key !== cacheKey) {
    let injectedChars = 0;
    let toolsChars = 0;
    let replyChars = 0;
    let thinkingChars = 0;
    let userChars = 0;
    let compacted = false;
    let turnIndex = 0;
    let estimatedActiveTotal = 0;
    let topConsumersRaw = [];
    let pendingToolCalls = [];
    let lastStepAtMs = 0;
    let lastStepRunning = false;
    let lastStepIndex = -1;

    try {
      const raw = readFileSync(logPath, 'utf8');
      const lines = raw.split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        const ln = lines[idx];
        if (!ln) continue;
        let obj;
        try {
          obj = JSON.parse(ln);
        } catch {
          continue;
        }
        const t = obj.type;
        const stepIndex = Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : idx;
        if (stepIndex > lastStepIndex) lastStepIndex = stepIndex;
        if (typeof obj.created_at === 'string' && obj.created_at) {
          const ts = Date.parse(obj.created_at);
          if (Number.isFinite(ts) && ts > lastStepAtMs) lastStepAtMs = ts;
        }
        lastStepRunning = typeof obj.status === 'string' && RUNNING_STATUS_RE.test(obj.status.trim());

        const contentStr = typeof obj.content === 'string' ? obj.content : '';
        const contentLen = contentStr.length;

        if (t === 'CHECKPOINT') {
          toolsChars = 0;
          replyChars = 0;
          thinkingChars = 0;
          userChars = 0;
          injectedChars = contentLen;
          compacted = true;
          estimatedActiveTotal = estimateTokensCjk(contentStr);
          topConsumersRaw = [];
          pendingToolCalls = [];
          continue;
        }
        if (t === 'CONFIG') {
          continue;
        }
        if (t === 'USER_INPUT') {
          turnIndex += 1;
          userChars += contentLen;
          pendingToolCalls = [];
          const cleanPrompt = cleanUserRequestSnippet(contentStr);
          const tok = estimateTokensCjk(cleanPrompt || contentStr);
          estimatedActiveTotal += tok;
          if (tok >= TOP_CONSUMER_MIN_TOKENS) {
            topConsumersRaw.push({
              stepIndex,
              turnIndex,
              kind: 'user',
              label: summarizeConsumerLabel('用户输入', cleanPrompt),
              rawTokens: tok,
            });
          }
        } else if (t === 'PLANNER_RESPONSE') {
          const thinkingStr = typeof obj.thinking === 'string' ? obj.thinking : '';
          replyChars += contentLen;
          thinkingChars += thinkingStr.length;
          const replyTok = estimateTokensCjk(contentStr);
          const thinkTok = estimateTokensCjk(thinkingStr);
          estimatedActiveTotal += replyTok + thinkTok;
          if (thinkTok >= TOP_CONSUMER_MIN_TOKENS) {
            topConsumersRaw.push({
              stepIndex,
              turnIndex: Math.max(1, turnIndex),
              kind: 'thinking',
              label: summarizeConsumerLabel('深度思考', thinkingStr),
              rawTokens: thinkTok,
            });
          }
          if (replyTok >= TOP_CONSUMER_MIN_TOKENS) {
            topConsumersRaw.push({
              stepIndex,
              turnIndex: Math.max(1, turnIndex),
              kind: 'model',
              label: summarizeConsumerLabel('助手回复', contentStr),
              rawTokens: replyTok,
            });
          }
          pendingToolCalls = [];
          if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
            for (const tc of obj.tool_calls) {
              let argsStr = '';
              try {
                argsStr = JSON.stringify(tc);
                toolsChars += argsStr.length;
              } catch {}
              const argsTok = estimateTokensCjk(argsStr);
              estimatedActiveTotal += argsTok;
              pendingToolCalls.push({ tc, argsTok });
            }
          }
        } else if (t === 'SYSTEM_MESSAGE' || t === 'ERROR_MESSAGE' || t === 'EPHEMERAL_MESSAGE') {
          injectedChars += contentLen;
          const tok = estimateTokensCjk(contentStr);
          estimatedActiveTotal += tok;
          if (tok >= TOP_CONSUMER_MIN_TOKENS) {
            const prefix = t === 'ERROR_MESSAGE' ? '错误输出' : '系统消息';
            topConsumersRaw.push({
              stepIndex,
              turnIndex: Math.max(1, turnIndex),
              kind: 'injected',
              label: summarizeConsumerLabel(prefix, contentStr),
              rawTokens: tok,
            });
          }
        } else {
          toolsChars += contentLen;
          const paired = pendingToolCalls.length > 0 ? pendingToolCalls.shift() : null;
          const tok = estimateTokensCjk(contentStr) + (paired ? paired.argsTok : 0);
          estimatedActiveTotal += estimateTokensCjk(contentStr);
          if (tok >= TOP_CONSUMER_MIN_TOKENS) {
            let label;
            if (paired) {
              const info = extractToolCallLabel(paired.tc);
              label = summarizeConsumerLabel(info.prefix, info.detail);
            } else {
              label = inferGenericStepLabel(contentStr);
            }
            topConsumersRaw.push({
              stepIndex,
              turnIndex: Math.max(1, turnIndex),
              kind: 'tool',
              label,
              rawTokens: tok,
            });
          }
        }
      }
    } catch {}

    parsed = {
      key: cacheKey,
      injectedChars,
      toolsChars,
      replyChars,
      thinkingChars,
      userChars,
      compacted,
      estimatedActiveTotal,
      topConsumersRaw,
      lastStepAtMs,
      lastStepRunning,
      lastStepIndex,
    };
    transcriptCache.set(logPath, parsed);
    if (transcriptCache.size > 128) {
      const oldest = transcriptCache.keys().next().value;
      transcriptCache.delete(oldest);
    }
  }

  const suppressTopConsumers =
    Boolean(hints.isPostCompactPending) &&
    Number.isFinite(Number(hints.lastCheckpointIdx)) &&
    parsed.lastStepIndex <= Number(hints.lastCheckpointIdx);
  const topConsumers = suppressTopConsumers
    ? []
    : finalizeTopConsumers(parsed.topConsumersRaw, parsed.estimatedActiveTotal, usedTokens);

  if (usedTokens <= 0) {
    return {
      ...empty,
      compacted: parsed.compacted,
      topConsumers,
      lastStepAtMs: parsed.lastStepAtMs,
      lastStepRunning: parsed.lastStepRunning,
      lastStepIndex: parsed.lastStepIndex,
    };
  }

  const injectedEst = Math.round(parsed.injectedChars / CHARS_PER_TOKEN);
  const toolsEst = Math.round(parsed.toolsChars / CHARS_PER_TOKEN);
  const replyEst = Math.round(parsed.replyChars / CHARS_PER_TOKEN);
  const thinkingLogEst = Math.round(parsed.thinkingChars / CHARS_PER_TOKEN);
  const thinkingApi = Math.max(0, Number(hints.thinkingSinceCompaction) || 0);
  const modelEst = replyEst + Math.max(thinkingLogEst, thinkingApi);
  const userEst = Math.round(parsed.userChars / CHARS_PER_TOKEN);

  const rawHeader = Number(hints.initialHeaderTokens);
  const baseline = Number.isFinite(rawHeader) && rawHeader > 0 ? rawHeader : 30000;
  const otherSum = injectedEst + toolsEst + modelEst + userEst;
  const systemEst = otherSum > 0 ? Math.min(usedTokens, Math.max(0, baseline)) : usedTokens;

  const scaled = scaleBucketsToTotal([systemEst, injectedEst, toolsEst, modelEst, userEst], usedTokens);
  return {
    compacted: parsed.compacted,
    items: buildBreakdownItems(scaled, usedTokens),
    topConsumers,
    lastStepAtMs: parsed.lastStepAtMs,
    lastStepRunning: parsed.lastStepRunning,
    lastStepIndex: parsed.lastStepIndex,
  };
}

function readDbRowsCached(conversationId, conversationsDir = CONVERSATIONS_DIR) {
  const dbPath = join(conversationsDir, `${conversationId}.db`);
  const st = statSafe(dbPath);
  if (!st) return null;

  const walSt = statSafe(`${dbPath}-wal`);
  const cacheSig = `${st.mtimeMs}:${st.size}:${walSt ? `${walSt.mtimeMs}:${walSt.size}` : '0'}`;
  const cached = dbCache.get(dbPath);
  if (cached && cached.sig === cacheSig) return cached.data;

  let db;
  let gmRows = [];
  let stepRows = [];
  try {
    db = openReadOnlyDb(dbPath);
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name)
    );
    if (tables.has('gen_metadata')) {
      gmRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    }
    if (tables.has('steps')) {
      const stepCols = new Set(
        db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name)
      );
      const idxExpr = stepCols.has('idx') ? 'idx' : 'rowid AS idx';
      const payloadExpr = stepCols.has('step_payload')
        ? ', CASE WHEN step_type = 23 THEN step_payload ELSE NULL END AS step_payload'
        : '';
      stepRows = db
        .prepare(`SELECT ${idxExpr}, step_type, metadata${payloadExpr} FROM steps`)
        .all();
    }
  } catch {
    return cached?.data || null;
  } finally {
    try {
      db?.close();
    } catch {}
  }

  let latestUsedTokens = 0;
  let latestLimitTokens = DEFAULT_LIMIT;
  let latestModel = '';
  let latestInput = 0;
  let latestCacheRead = 0;
  let latestCtx3Buf = null;
  let lastAnyCtx3Buf = null;
  let firstHeaderTokens = 0;
  let lastCpStart = 0;
  let compactedCount = 0;
  let thinkingSinceCompaction = 0;
  let prevReqModel = '';
  let lastCacheColdStart = false;
  let lastCacheColdReason = '';
  let cacheMissStreak = 0;
  let cacheMissTokens = 0;
  let lastLlmStepIdx = -1;

  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  const calls = [];

  let modelTimeSec = 0;
  let sumTtft = 0;
  let ttftCount = 0;
  const sessionTpsBucket = createTpsBucket();
  const byModelMap = new Map();
  let latestModelKey = '';
  let lastTps = null;
  let lastDecodeTps = null;
  let totalOutputForSpeed = 0;
  let totalDurationForSpeed = 0;
  let requestCount = 0;

  for (const r of gmRows) {
    const top = readFields(r.data, TOP_WANT);
    if (!top[1]) continue;
    const m = readFields(top[1], META_WANT, META_REPEAT);
    const u = m[4] ? readFields(m[4], USAGE_WANT) : {};
    const c9 = m[9] ? readFields(m[9], CTX_PARENT_WANT) : {};
    const ctx = c9[10] ? readFields(c9[10], CTX_WANT) : {};

    const input = Number(u[2] || 0);
    const output = Number(u[3] || 0);
    const cacheRead = Number(u[5] || 0);
    const thinkingOut = Number(u[9] || 0);
    const ctxUsed = Number(ctx[1] || 0);
    const ctxCap = Number(ctx[4] || 0);
    const cpStart = Number(c9[1] || 0);

    const ttft = m[11] ? decodeDuration(m[11]) : null;
    const streaming = m[12] ? decodeDuration(m[12]) : null;
    const duration = ttft !== null && streaming !== null ? ttft + streaming : null;
    const modelName = decodeUtf8(m[21]) || decodeUtf8(m[19]);
    const modelKey = normalizeModelKey(m[19], m[21]);

    if (modelName) latestModel = modelName;
    if (modelKey) latestModelKey = modelKey;
    if (ctxCap > 0) latestLimitTokens = ctxCap;

    if (!firstHeaderTokens && (ctxUsed > 0 || input + cacheRead > 0)) {
      firstHeaderTokens = ctxUsed > 0 ? ctxUsed : input + cacheRead;
    }
    if (cpStart > lastCpStart) {
      compactedCount += 1;
      lastCpStart = cpStart;
      thinkingSinceCompaction = 0;
      latestCtx3Buf = null;
      cacheMissStreak = 0;
      cacheMissTokens = 0;
    }
    thinkingSinceCompaction += thinkingOut;

    if (input + cacheRead > 0) {
      latestUsedTokens = input + cacheRead;
    } else if (ctxUsed > 0) {
      latestUsedTokens = ctxUsed;
    }
    if (ctx[3] && ctx[3].length > 0) {
      latestCtx3Buf = ctx[3];
      lastAnyCtx3Buf = ctx[3];
    }

    if (input + cacheRead > 0 || output > 0) {
      totalUncachedInput += input;
      totalCacheRead += cacheRead;
      totalOutput += output;
      const blobHash =
        r.data && r.data.length > 0
          ? createHash('sha256').update(r.data).digest('hex')
          : '';
      calls.push({
        blobHash,
        input,
        cacheRead,
        output,
        hasInput: input + cacheRead > 0,
      });
    }

    if (input + cacheRead > 0) {
      if (cacheRead === 0 && requestCount > 0) {
        const isModelSwitch = Boolean(prevReqModel && modelName && prevReqModel !== modelName);
        lastCacheColdStart = true;
        lastCacheColdReason = isModelSwitch ? 'model_switch' : 'cold_start';
        if (isModelSwitch) {
          // Single cold start right after switching models is expected; only warn if the next step also misses.
          cacheMissStreak = 1;
          cacheMissTokens = input;
        } else {
          cacheMissStreak += 1;
          cacheMissTokens += input;
        }
      } else {
        lastCacheColdStart = false;
        lastCacheColdReason = '';
        if (cacheRead > 0) {
          cacheMissStreak = 0;
          cacheMissTokens = 0;
        }
      }
      if (modelName) prevReqModel = modelName;
      latestInput = input;
      latestCacheRead = cacheRead;
      requestCount += 1;
      if (Array.isArray(m[20])) {
        for (const kvBuf of m[20]) {
          const kv = readFields(kvBuf, KV_WANT);
          if (kv[1] && decodeUtf8(kv[1]) === 'last_step_index' && kv[2]) {
            const parsedIdx = Number.parseInt(decodeUtf8(kv[2]), 10);
            if (Number.isFinite(parsedIdx) && parsedIdx >= 0) {
              lastLlmStepIdx = parsedIdx;
            }
            break;
          }
        }
      }
    }

    if (ttft !== null && ttft > 0) {
      sumTtft += ttft;
      ttftCount += 1;
    }

    if (duration !== null && duration > 0) {
      modelTimeSec += duration;
    }

    if (isFallbackDecodeSample(output, streaming)) {
      const isPrimary =
        streaming >= DECODE_TPS_GATES.primaryMinStreamingSec &&
        output >= DECODE_TPS_GATES.primaryMinOutputTokens;
      addTpsSample(sessionTpsBucket, output, streaming, isPrimary);
      if (modelKey) {
        let modelBucket = byModelMap.get(modelKey);
        if (!modelBucket) {
          modelBucket = createTpsBucket();
          byModelMap.set(modelKey, modelBucket);
        }
        addTpsSample(modelBucket, output, streaming, isPrimary);
      }
      lastDecodeTps = output / streaming;
    }

    if (output > 0 && duration !== null && duration > 0) {
      lastTps = output / duration;
      totalOutputForSpeed += output;
      totalDurationForSpeed += duration;
    }
  }

  let turns = 0;
  let plannerSteps = 0;
  let toolSteps = 0;
  let checkpointSteps = 0;
  let lastCheckpointIdx = -1;
  let lastCheckpointSummaryChars = 0;
  let latestStepTsSec = 0;
  let latestPlannerStepTsSec = 0;
  const stepTsByIdx = new Map();
  const toolIntervals = [];

  for (const s of stepRows) {
    const stepIdxNum = Number(s.idx);
    let sm = null;
    if (s.metadata) {
      sm = readFields(s.metadata, STEP_TIME_WANT);
      const tStart = decodeTimestamp(sm[1]);
      const tEnd = decodeTimestamp(sm[8]) ?? decodeTimestamp(sm[32]);
      const tsBest = tEnd ?? tStart;
      if (tsBest !== null) {
        if (Number.isFinite(stepIdxNum)) {
          stepTsByIdx.set(stepIdxNum, tsBest);
        }
        if (tsBest > latestStepTsSec) {
          latestStepTsSec = tsBest;
        }
        if (s.step_type === STEP_PLANNER_RESPONSE && tsBest > latestPlannerStepTsSec) {
          latestPlannerStepTsSec = tsBest;
        }
      }
      if (
        s.step_type === STEP_TOOL_GENERIC &&
        tStart !== null &&
        tEnd !== null &&
        tEnd >= tStart &&
        tEnd - tStart < 3600
      ) {
        toolIntervals.push([tStart, tEnd]);
      }
    }
    if (s.step_type === STEP_USER_INPUT) {
      turns += 1;
    } else if (s.step_type === STEP_PLANNER_RESPONSE) {
      plannerSteps += 1;
    } else if (s.step_type === STEP_CHECKPOINT) {
      checkpointSteps += 1;
      const cpIdx = Number(s.idx);
      if (Number.isFinite(cpIdx) && cpIdx > lastCheckpointIdx) {
        lastCheckpointIdx = cpIdx;
        if (s.step_payload && s.step_payload.length > 0) {
          const cpTop = readFields(s.step_payload, CP_TOP_WANT);
          const cpBody = cpTop[30] ? readFields(cpTop[30], CP_BODY_WANT) : {};
          lastCheckpointSummaryChars = cpBody[5] ? decodeUtf8(cpBody[5]).length : 0;
        } else {
          lastCheckpointSummaryChars = 0;
        }
      }
    } else if (s.step_type === STEP_TOOL_GENERIC) {
      toolSteps += 1;
    }
  }
  compactedCount = Math.max(compactedCount, checkpointSteps);

  const lastAnyNative = lastAnyCtx3Buf ? decodeNativeBreakdown(lastAnyCtx3Buf) : null;
  const lastSystemTokens = lastAnyNative ? lastAnyNative.systemTok : 0;
  let nativeBreakdown = latestCtx3Buf
    ? (latestCtx3Buf === lastAnyCtx3Buf ? lastAnyNative : decodeNativeBreakdown(latestCtx3Buf))
    : null;

  const isPostCompactPending = checkpointSteps > 0 && lastCheckpointIdx > lastCpStart;
  if (isPostCompactPending) {
    latestCtx3Buf = null;
    thinkingSinceCompaction = 0;
    const limit = latestLimitTokens || DEFAULT_LIMIT;
    const systemBase =
      lastSystemTokens > 0
        ? lastSystemTokens
        : firstHeaderTokens > 0
          ? Math.min(firstHeaderTokens, 35000)
          : 30000;
    const summaryEst = Math.round(lastCheckpointSummaryChars / CHARS_PER_TOKEN);
    latestUsedTokens = Math.min(limit, systemBase + summaryEst);
    latestInput = 0;
    latestCacheRead = 0;
    lastCacheColdStart = false;
    lastCacheColdReason = '';
    cacheMissStreak = 0;
    cacheMissTokens = 0;
    nativeBreakdown = {
      total: systemBase + summaryEst,
      systemTok: systemBase,
      injectedTok: summaryEst,
      toolsTok: 0,
      modelTok: 0,
      userTok: 0,
      compacted: true,
    };
  }

  const steps = plannerSteps + toolSteps;
  const toolTimeSec = sumMergedIntervals(toolIntervals);
  const avgTtftSec = ttftCount > 0 ? sumTtft / ttftCount : null;
  const sessionDecodeTps = resolveBucketTps(sessionTpsBucket);
  const currentModelDecodeTps = latestModelKey
    ? resolveBucketTps(byModelMap.get(latestModelKey))
    : null;
  const decodeTps = currentModelDecodeTps ?? sessionDecodeTps ?? null;
  const distinctModelCount = byModelMap.size;
  const avgTps =
    totalOutputForSpeed > 0 && totalDurationForSpeed > 0
      ? totalOutputForSpeed / totalDurationForSpeed
      : null;

  const lastTotalIn = latestInput + latestCacheRead;
  const lastCachePct = lastTotalIn > 0 ? (latestCacheRead / lastTotalIn) * 100 : null;

  const cumTotalIn = totalUncachedInput + totalCacheRead;
  const cumCachePct = cumTotalIn > 0 ? (totalCacheRead / cumTotalIn) * 100 : null;
  const totalTokens = totalUncachedInput + totalCacheRead + totalOutput;

  const llmStepTsSec =
    lastLlmStepIdx >= 0
      ? (stepTsByIdx.get(lastLlmStepIdx + 1) ?? stepTsByIdx.get(lastLlmStepIdx) ?? 0)
      : 0;
  const resolvedLlmTsSec = llmStepTsSec > 0 ? llmStepTsSec : latestPlannerStepTsSec;
  const lastActivityMs =
    latestStepTsSec > 0
      ? Math.round(latestStepTsSec * 1000)
      : Math.round(Math.max(st.mtimeMs, walSt?.mtimeMs || 0));
  const lastLlmActivityMs =
    resolvedLlmTsSec > 0 ? Math.round(resolvedLlmTsSec * 1000) : 0;

  const data = {
    usedTokens: latestUsedTokens,
    limitTokens: latestLimitTokens || DEFAULT_LIMIT,
    model: latestModel || '—',
    lastTps,
    avgTps,
    decodeTps,
    sessionDecodeTps,
    distinctModelCount,
    lastDecodeTps,
    avgTtftSec,
    modelTimeSec,
    toolTimeSec,
    turns,
    steps,
    toolSteps,
    totalTokens,
    totalUncachedInput,
    totalCacheRead,
    totalOutput,
    lastCacheTokens: latestCacheRead,
    lastCachePct,
    cumCacheTokens: totalCacheRead,
    cumCachePct,
    requestCount,
    nativeBreakdown,
    firstHeaderTokens,
    lastSystemTokens,
    thinkingSinceCompaction,
    compactedCount,
    lastCacheColdStart,
    lastCacheColdReason,
    cacheMissStreak,
    cacheMissTokens,
    isPostCompactPending,
    lastCheckpointIdx,
    lastActivityMs,
    lastLlmActivityMs,
    calls,
  };

  dbCache.set(dbPath, { sig: cacheSig, data });
  if (dbCache.size > 256) {
    const oldest = dbCache.keys().next().value;
    dbCache.delete(oldest);
  }
  return data;
}

export function readConversationMetrics(
  conversationId,
  { fallbackToRecent = false, conversationsDir = CONVERSATIONS_DIR, brainDir = BRAIN_DIR } = {}
) {
  const clean = typeof conversationId === 'string' ? conversationId.trim() : '';
  const resolvedId = fallbackToRecent
    ? resolveConversationId(clean)
    : (ID_RE.test(clean) ? clean : '');
  const raw = resolvedId ? readDbRowsCached(resolvedId, conversationsDir) : null;

  const mainUncached = raw?.totalUncachedInput || 0;
  const mainCacheRead = raw?.totalCacheRead || 0;
  const mainOutput = raw?.totalOutput || 0;
  const mainTotalTokens = raw?.totalTokens || 0;
  const mainRequestCount = raw?.requestCount || 0;

  let subagentCount = 0;
  let subagentUncached = 0;
  let subagentCacheRead = 0;
  let subagentOutput = 0;
  let subagentRequestCount = 0;

  if (resolvedId && raw && conversationsDir === CONVERSATIONS_DIR) {
    const seenHashes = new Set();
    for (const c of raw.calls || []) {
      if (c.blobHash) seenHashes.add(c.blobHash);
    }

    const descendantIds = getDescendantConversationIds(resolvedId);
    for (const childId of descendantIds) {
      const childRaw = readDbRowsCached(childId, conversationsDir);
      if (!childRaw || !Array.isArray(childRaw.calls) || childRaw.calls.length === 0) continue;

      let cUn = 0;
      let cCache = 0;
      let cOut = 0;
      let cReqs = 0;
      const childHashes = [];

      for (const c of childRaw.calls) {
        if (c.blobHash && seenHashes.has(c.blobHash)) continue;
        if (c.blobHash) childHashes.push(c.blobHash);
        cUn += c.input;
        cCache += c.cacheRead;
        cOut += c.output;
        if (c.hasInput) cReqs += 1;
      }

      if (cUn + cCache + cOut > 0) {
        subagentCount += 1;
        subagentUncached += cUn;
        subagentCacheRead += cCache;
        subagentOutput += cOut;
        subagentRequestCount += cReqs;
        for (const h of childHashes) seenHashes.add(h);
      }
    }
  }

  const totalUncachedInput = mainUncached + subagentUncached;
  const totalCacheRead = mainCacheRead + subagentCacheRead;
  const totalOutput = mainOutput + subagentOutput;
  const totalTokens = totalUncachedInput + totalCacheRead + totalOutput;
  const subagentTotalTokens = subagentUncached + subagentCacheRead + subagentOutput;
  const cumTotalIn = totalUncachedInput + totalCacheRead;
  const cumCachePct = cumTotalIn > 0 ? (totalCacheRead / cumTotalIn) * 100 : null;
  const requestCount = mainRequestCount + subagentRequestCount;

  const usedTokens = raw?.usedTokens || 0;
  const limitTokens = raw?.limitTokens || DEFAULT_LIMIT;
  const remainingTokens = Math.max(0, limitTokens - usedTokens);
  const usedPct = limitTokens > 0 ? Math.min(100, (usedTokens / limitTokens) * 100) : 0;
  const tier = classifyTier(usedPct);
  const transcriptInfo = readTranscriptBreakdown(
    resolvedId,
    usedTokens,
    {
      initialHeaderTokens: raw?.lastSystemTokens || raw?.firstHeaderTokens,
      thinkingSinceCompaction: raw?.thinkingSinceCompaction,
      isPostCompactPending: raw?.isPostCompactPending,
      lastCheckpointIdx: raw?.lastCheckpointIdx,
    },
    brainDir
  );
  const breakdown =
    raw?.nativeBreakdown && usedTokens > 0
      ? formatNativeBreakdown(raw.nativeBreakdown, usedTokens)
      : transcriptInfo;
  const compacted = Boolean((raw?.compactedCount || 0) > 0 || breakdown.compacted);
  const compactedCount = raw?.compactedCount || (breakdown.compacted ? 1 : 0);
  const lastActivityMs = Math.max(raw?.lastActivityMs || 0, transcriptInfo.lastStepAtMs || 0);
  const lastLlmActivityMs = raw?.lastLlmActivityMs || lastActivityMs;
  const isPostCompactPending = Boolean(raw?.isPostCompactPending);
  const cachePolicy = getCacheIdlePolicy(raw?.model || '');
  const isRunning = Boolean(transcriptInfo.lastStepRunning);

  return {
    conversationId: resolvedId,
    usedTokens,
    remainingTokens,
    limitTokens,
    usedPct,
    tier,
    model: raw?.model || '—',
    lastTps: raw?.lastTps ?? null,
    avgTps: raw?.avgTps ?? null,
    decodeTps: raw?.decodeTps ?? null,
    sessionDecodeTps: raw?.sessionDecodeTps ?? null,
    distinctModelCount: raw?.distinctModelCount || 0,
    lastDecodeTps: raw?.lastDecodeTps ?? null,
    avgTtftSec: raw?.avgTtftSec ?? null,
    modelTimeSec: raw?.modelTimeSec || 0,
    toolTimeSec: raw?.toolTimeSec || 0,
    turns: raw?.turns || 0,
    steps: raw?.steps || 0,
    toolSteps: raw?.toolSteps || 0,
    totalTokens,
    totalUncachedInput,
    totalCacheRead,
    totalOutput,
    mainTotalTokens,
    mainRequestCount,
    subagentCount,
    subagentTotalTokens,
    subagentRequestCount,
    lastCacheTokens: raw?.lastCacheTokens || 0,
    lastCachePct: raw?.lastCachePct ?? null,
    lastCacheColdStart: Boolean(raw?.lastCacheColdStart),
    lastCacheColdReason: raw?.lastCacheColdReason || '',
    cacheMissStreak: raw?.cacheMissStreak || 0,
    cacheMissTokens: raw?.cacheMissTokens || 0,
    lastActivityMs,
    lastLlmActivityMs,
    isPostCompactPending,
    cacheIdleThresholdMin: cachePolicy.idleMin,
    cacheModelLabel: cachePolicy.label,
    isRunning,
    topConsumers: transcriptInfo.topConsumers || [],
    cumCacheTokens: totalCacheRead,
    cumCachePct,
    requestCount,
    compacted,
    compactedCount,
    breakdown: breakdown.items,
    updatedAt: Date.now(),
  };
}

export function readRecentConversationMetrics(limit = 40) {
  const recent = listRecentConversations(limit);
  const map = Object.create(null);
  for (const item of recent) {
    map[item.id] = readConversationMetrics(item.id);
  }
  return map;
}
