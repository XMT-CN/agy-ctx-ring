/**
 * Zero-dependency local Antigravity language_server discovery & ConnectRPC client.
 *
 * Discovers the active loopback port and CSRF token from Antigravity's native
 * daemon discovery files (`~/.gemini/antigravity/daemon/{hub,ls}_*.json` and
 * `~/.gemini/antigravity-cli/daemon/cli-server.json`), and sends ConnectRPC
 * requests (e.g. `SendUserCascadeMessage` for one-click `/compact`).
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService/';
const DISCOVERY_CACHE_TTL_MS = 10_000;
const SLASH_INFO_CACHE_TTL_MS = 5 * 60 * 1000;
const DAEMON_FILE_RE = /^(?:(?:hub|ls)_.*\.json|cli-server\.json)$/i;
const DEFAULT_COMPACT_SLASH_INFO = Object.freeze({
  name: 'compact',
  type: 'SLASH_COMMAND_TYPE_SYSTEM',
  icon: 'collapse_all',
});

const discoveryCache = {
  target: null,
  expiresAt: 0,
  dirsKey: '',
};

const compactInfoCache = {
  info: null,
  expiresAt: 0,
  dirsKey: '',
};

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function getDaemonDiscoveryDirs(explicitDirs = null) {
  if (Array.isArray(explicitDirs) && explicitDirs.length > 0) {
    return explicitDirs.filter((d) => typeof d === 'string' && d.trim().length > 0);
  }
  const home = homedir();
  const candidates = [];
  const envDir = (process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envDir) {
    candidates.push(join(resolve(envDir), 'daemon'));
  }
  if (home) {
    candidates.push(join(home, '.gemini', 'antigravity', 'daemon'));
    candidates.push(join(home, '.gemini', 'antigravity-cli', 'daemon'));
  }
  if (process.platform === 'win32') {
    const appData = (process.env.APPDATA || '').trim() || (home ? join(home, 'AppData', 'Roaming') : '');
    const localAppData = (process.env.LOCALAPPDATA || '').trim() || (home ? join(home, 'AppData', 'Local') : '');
    if (appData) candidates.push(join(appData, 'Antigravity', 'daemon'));
    if (localAppData) candidates.push(join(localAppData, 'Antigravity', 'daemon'));
  }
  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    const resolved = resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(dir);
    }
  }
  return out;
}

export function parseDaemonDiscoveryRecord(rawObj, fileName, mtimeMs = 0) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const pid = Number(rawObj.pid || 0);
  const httpsPort = Number(rawObj.httpsPort || rawObj.https_port || 0);
  const httpPort = Number(rawObj.httpPort || rawObj.http_port || 0);
  const hasHttps = Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort <= 65535;
  const hasHttp = Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535;
  if (!hasHttps && !hasHttp) return null;

  const scheme = hasHttps ? 'https' : 'http';
  const port = hasHttps ? httpsPort : httpPort;
  const csrfToken = String(rawObj.csrfToken || rawObj.csrf_token || '').trim();
  const version = String(rawObj.lsVersion || rawObj.version || '').trim();
  const subclientType = String(rawObj.subclientType || rawObj.subclient_type || '').trim().toLowerCase();
  const lowerName = String(fileName || '').toLowerCase();
  const isHub = subclientType === 'hub' || lowerName.startsWith('hub_');
  const isCli = lowerName === 'cli-server.json';
  const rank = isHub ? 3 : isCli ? 1 : 2;

  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
    scheme,
    port,
    csrfToken,
    version,
    isHub,
    isCli,
    rank,
    mtimeMs: Number(mtimeMs) || 0,
  };
}

export function clearDiscoveryCache() {
  discoveryCache.target = null;
  discoveryCache.expiresAt = 0;
  discoveryCache.dirsKey = '';
  compactInfoCache.info = null;
  compactInfoCache.expiresAt = 0;
  compactInfoCache.dirsKey = '';
}

export function discoverLanguageServer({
  daemonDirs = null,
  forceRefresh = false,
  checkPid = isPidAlive,
} = {}) {
  const dirs = getDaemonDiscoveryDirs(daemonDirs);
  const dirsKey = dirs.join('|');
  const now = Date.now();
  if (
    !forceRefresh &&
    discoveryCache.target &&
    discoveryCache.dirsKey === dirsKey &&
    now < discoveryCache.expiresAt
  ) {
    return discoveryCache.target;
  }

  const candidates = [];
  for (let dIdx = 0; dIdx < dirs.length; dIdx++) {
    const dir = dirs[dIdx];
    if (!existsSync(dir)) continue;
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!DAEMON_FILE_RE.test(name)) continue;
      const fullPath = join(dir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size <= 0 || st.size > 65536) continue;
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
        const rec = parseDaemonDiscoveryRecord(parsed, name, st.mtimeMs);
        if (!rec) continue;
        if (rec.pid > 0 && typeof checkPid === 'function' && !checkPid(rec.pid)) {
          continue;
        }
        candidates.push({ ...rec, dirOrder: dIdx });
      } catch {
        // Ignore transient half-written or unreadable discovery files.
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.dirOrder !== b.dirOrder) return a.dirOrder - b.dirOrder;
    if (a.rank !== b.rank) return b.rank - a.rank;
    return b.mtimeMs - a.mtimeMs;
  });

  const best = candidates[0] || null;
  discoveryCache.target = best;
  discoveryCache.dirsKey = dirsKey;
  discoveryCache.expiresAt = now + (best ? DISCOVERY_CACHE_TTL_MS : 2000);
  return best;
}

function postLoopbackJson({ scheme, port, path, headers, body, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const isHttps = scheme === 'https';
    const mod = isHttps ? https : http;
    const payloadBuf = Buffer.from(body, 'utf8');
    const req = mod.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payloadBuf.length,
          ...headers,
        },
        // Loopback language_server uses an ephemeral self-signed certificate when HTTPS is enabled.
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolvePromise({
            status: res.statusCode || 0,
            text,
          });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      const err = new Error(`LS RPC timeout (${timeoutMs}ms)`);
      err.code = 'RPC_TIMEOUT';
      req.destroy(err);
    });
    req.on('error', (err) => rejectPromise(err));
    req.write(payloadBuf);
    req.end();
  });
}

function classifyRpcError(err) {
  const msg = String(err?.message || '');
  if (err?.code === 'RPC_TIMEOUT' || /timeout/i.test(msg)) {
    return 'rpc_timeout';
  }
  const code = String(err?.code || '');
  if (/^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|EADDRNOTAVAIL)$/.test(code)) {
    return `rpc_connect_error:${code}`;
  }
  return msg || 'rpc_error';
}

export async function callLsRpc(
  method,
  payload = {},
  {
    daemonDirs = null,
    timeoutMs = 4000,
    extraHeaders = {},
    checkPid = isPidAlive,
    retryOnError = true,
  } = {}
) {
  let target = discoverLanguageServer({ daemonDirs, checkPid });
  if (!target) {
    return { ok: false, status: 0, error: 'language_server_not_found' };
  }

  const doRequest = async (t) => {
    const headers = {
      'Connect-Protocol-Version': '1',
      ...extraHeaders,
    };
    if (t.csrfToken) {
      headers['x-codeium-csrf-token'] = t.csrfToken;
    }
    return postLoopbackJson({
      scheme: t.scheme,
      port: t.port,
      path: `${LS_SERVICE_PREFIX}${method}`,
      headers,
      body: JSON.stringify(payload || {}),
      timeoutMs,
    });
  };

  try {
    let res = await doRequest(target);
    if (res.status === 401 || res.status === 403) {
      const refreshed = discoverLanguageServer({ daemonDirs, forceRefresh: true, checkPid });
      if (refreshed && (refreshed.port !== target.port || refreshed.csrfToken !== target.csrfToken)) {
        target = refreshed;
        res = await doRequest(target);
      }
    }
    if (res.status >= 200 && res.status < 300) {
      let data = null;
      try {
        data = res.text ? JSON.parse(res.text) : {};
      } catch {
        data = {};
      }
      return { ok: true, status: res.status, data };
    }
    return {
      ok: false,
      status: res.status,
      error: `http_${res.status}`,
    };
  } catch (err) {
    const errCode = classifyRpcError(err);
    clearDiscoveryCache();
    // Never retry non-idempotent mutations after timeout/ambiguous transport failure.
    const canRetryAfterError =
      retryOnError || (errCode.startsWith('rpc_connect_error:ECONNREFUSED'));
    if (!canRetryAfterError) {
      return { ok: false, status: 0, error: errCode };
    }
    const refreshed = discoverLanguageServer({ daemonDirs, forceRefresh: true, checkPid });
    if (refreshed && (refreshed.port !== target.port || refreshed.scheme !== target.scheme)) {
      try {
        const res = await doRequest(refreshed);
        if (res.status >= 200 && res.status < 300) {
          let data = null;
          try {
            data = res.text ? JSON.parse(res.text) : {};
          } catch {
            data = {};
          }
          return { ok: true, status: res.status, data };
        }
        return { ok: false, status: res.status, error: `http_${res.status}` };
      } catch (err2) {
        return { ok: false, status: 0, error: classifyRpcError(err2) };
      }
    }
    return { ok: false, status: 0, error: errCode };
  }
}

export async function resolveCompactSlashInfo(options = {}) {
  const dirsKey = getDaemonDiscoveryDirs(options.daemonDirs || null).join('|');
  const now = Date.now();
  if (
    !options.forceRefresh &&
    compactInfoCache.info &&
    compactInfoCache.dirsKey === dirsKey &&
    now < compactInfoCache.expiresAt
  ) {
    return compactInfoCache.info;
  }

  let model = 'MODEL_PLACEHOLDER_M318';
  try {
    const mc = await callLsRpc('GetCascadeModelConfigData', {}, { ...options, timeoutMs: 2500 });
    const configs = mc.ok && Array.isArray(mc.data?.clientModelConfigs) ? mc.data.clientModelConfigs : [];
    const first = configs.find((c) => c?.modelOrAlias?.model)?.modelOrAlias?.model;
    if (first) model = first;
  } catch {}

  try {
    const sc = await callLsRpc(
      'GetSlashCommands',
      {
        cascadeConfig: {
          plannerConfig: {
            requestedModel: { model },
          },
        },
      },
      { ...options, timeoutMs: 3500 }
    );
    const cmds = sc.ok && Array.isArray(sc.data?.commands) ? sc.data.commands : [];
    const match = cmds.find((c) => String(c?.info?.name || c?.name || '').toLowerCase() === 'compact');
    if (match && match.info && typeof match.info === 'object') {
      compactInfoCache.info = match.info;
      compactInfoCache.dirsKey = dirsKey;
      compactInfoCache.expiresAt = now + SLASH_INFO_CACHE_TTL_MS;
      return match.info;
    }
  } catch {}

  return { ...DEFAULT_COMPACT_SLASH_INFO };
}

export async function sendCompactCommand(conversationId, options = {}) {
  const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!cid) {
    return { ok: false, via: 'rpc', error: 'invalid_conversation_id' };
  }
  const compactInfo = await resolveCompactSlashInfo(options);
  const rawReqId =
    typeof options.clientMessageId === 'string' && options.clientMessageId.trim()
      ? options.clientMessageId.trim()
      : typeof options.reqId === 'string' && options.reqId.trim()
        ? options.reqId.trim()
        : '';
  const msgId = rawReqId
    ? (rawReqId.startsWith('acr-') ? rawReqId : `acr-${rawReqId}`)
    : `acr-${randomUUID()}`;
  const res = await callLsRpc(
    'SendUserCascadeMessage',
    {
      cascadeId: cid,
      items: [
        {
          item: {
            slashCommand: {
              info: compactInfo,
            },
          },
        },
      ],
    },
    {
      ...options,
      retryOnError: false,
      timeoutMs: options.timeoutMs || 8000,
      extraHeaders: {
        'X-Client-Message-Id': msgId,
      },
    }
  );
  return {
    ok: res.ok,
    via: 'rpc',
    status: res.status,
    error: res.ok ? '' : res.error || 'rpc_failed',
  };
}
