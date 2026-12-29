/**
 * Zero-patch runtime CDP injector for agy-ctx-ring.
 *
 * Connects directly to Antigravity's loopback CDP port (`127.0.0.1` / `[::1]`)
 * via raw `node:http` + RFC 6455 Upgrade (100% immune to system HTTP proxies
 * such as Clash / v2rayN / `HTTP_PROXY` on Windows 11), mounts a DSH-style
 * 3-segment bottom status bar inside every visible composer pane, and pushes
 * live metrics every 1.5s or immediately on binding notify.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getCacheIdlePolicy } from './telemetry.mjs';
import { buildInjectedScript } from './ui_shared.mjs';

const PLUGIN_VERSION = '1.5.1';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const FALLBACK_DEBUG_PORTS = Object.freeze([9222]);
const COMPACT_DEDUP_WINDOW_MS = 10_000;
const ACTION_REQ_TTL_MS = 60_000;

function resolveAgyRoot(env = process.env, home = homedir()) {
  const envDir = String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (envDir) return resolve(envDir);
  return join(home, '.gemini', 'antigravity');
}

function getDefaultStatusFile() {
  return join(resolveAgyRoot(), 'plugin_data', 'agy-ctx-ring', 'status.json');
}

export function getDefaultLockFile() {
  return join(resolveAgyRoot(), 'plugin_data', 'agy-ctx-ring', 'sidecar.lock.json');
}

function isPidAliveDefault(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Cross-platform single-instance lock & orphan self-termination guard.
 *
 * When a newer sidecar starts, it claims `sidecar.lock.json` with a fresh
 * `instanceId` and `pid`. Any older sidecar (including orphaned instances left
 * behind when Antigravity restarts its language_server) detects takeover within
 * `pollMs` and exits cleanly WITHOUT unmounting the newer instance's page UI.
 */
export function createSingleInstanceGuard({
  lockFile = getDefaultLockFile(),
  pid = process.pid,
  ppid = process.ppid,
  platform = process.platform,
  pollMs = 2500,
  getCurrentPpid = () => process.ppid,
  checkPid = isPidAliveDefault,
  onSuperseded = null,
} = {}) {
  const instanceId = `${pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const initialPpid = Number(ppid) || 0;
  let active = true;
  let owner = true;
  let timer = null;

  const readLock = () => {
    try {
      if (!lockFile || !existsSync(lockFile)) return null;
      const raw = JSON.parse(readFileSync(lockFile, 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  };

  const claimLock = () => {
    if (!lockFile) return;
    try {
      mkdirSync(dirname(lockFile), { recursive: true });
      writeFileSync(
        lockFile,
        JSON.stringify(
          {
            instanceId,
            pid,
            ppid: initialPpid,
            version: PLUGIN_VERSION,
            startedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf8'
      );
    } catch {}
  };

  claimLock();

  const check = () => {
    if (!active) return { ok: false, reason: 'stopped' };

    if (lockFile) {
      const cur = readLock();
      if (cur && cur.instanceId && cur.instanceId !== instanceId) {
        const otherPid = Number(cur.pid) || 0;
        if (otherPid > 0 && otherPid !== pid && checkPid(otherPid)) {
          owner = false;
          active = false;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          if (typeof onSuperseded === 'function') {
            onSuperseded('superseded_by_newer_instance', cur);
          }
          return { ok: false, reason: 'superseded_by_newer_instance' };
        }
        // Stale lock from a dead process — reclaim it.
        claimLock();
      } else if (!cur) {
        claimLock();
      }
    }

    if (platform !== 'win32' && initialPpid > 1) {
      const nowPpid = Number(getCurrentPpid()) || 0;
      if (nowPpid === 1) {
        active = false;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        if (typeof onSuperseded === 'function') {
          onSuperseded('orphan_ppid_1', null);
        }
        return { ok: false, reason: 'orphan_ppid_1' };
      }
    }

    return { ok: true, reason: '' };
  };

  if (pollMs > 0) {
    timer = setInterval(check, pollMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  const release = () => {
    active = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (!lockFile) return;
    try {
      const cur = readLock();
      if (cur && cur.instanceId === instanceId) {
        unlinkSync(lockFile);
      }
    } catch {}
  };

  return {
    instanceId,
    isOwner: () => owner,
    check,
    release,
  };
}

function scanAntigravitySubdirs(baseDir, { includeUserData = false } = {}) {
  const out = [];
  if (!baseDir || !existsSync(baseDir)) return out;
  let names;
  try {
    names = readdirSync(baseDir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^antigravity/i.test(name)) continue;
    const sub = join(baseDir, name);
    out.push(join(sub, 'DevToolsActivePort'));
    if (includeUserData) {
      out.push(join(sub, 'User Data', 'DevToolsActivePort'));
    }
  }
  return out;
}

export function getDevToolsPortCandidates({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  scanDisk = true,
} = {}) {
  const raw = [];
  const explicit = String(env?.AGY_CTX_RING_DEVTOOLS_PORT_FILE || '').trim();
  if (explicit) {
    raw.push(resolve(explicit));
  }

  const agyEnvDir = String(env?.ANTIGRAVITY_APP_DATA_DIR || '').trim();

  if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support');
    raw.push(join(appSupport, 'Antigravity', 'DevToolsActivePort'));
    raw.push(join(appSupport, 'Google', 'Antigravity', 'DevToolsActivePort'));
    if (scanDisk) {
      raw.push(...scanAntigravitySubdirs(appSupport));
      raw.push(...scanAntigravitySubdirs(join(appSupport, 'Google')));
    }
  } else if (platform === 'win32') {
    const appData = String(env?.APPDATA || '').trim() || join(home, 'AppData', 'Roaming');
    const localAppData = String(env?.LOCALAPPDATA || '').trim() || join(home, 'AppData', 'Local');
    raw.push(join(appData, 'Antigravity', 'DevToolsActivePort'));
    raw.push(join(localAppData, 'Antigravity', 'DevToolsActivePort'));
    raw.push(join(localAppData, 'Antigravity', 'User Data', 'DevToolsActivePort'));
    raw.push(join(appData, 'Antigravity', 'User Data', 'DevToolsActivePort'));
    raw.push(join(appData, 'Google', 'Antigravity', 'DevToolsActivePort'));
    raw.push(join(localAppData, 'Google', 'Antigravity', 'DevToolsActivePort'));
    raw.push(join(localAppData, 'Google', 'Antigravity', 'User Data', 'DevToolsActivePort'));
    if (scanDisk) {
      raw.push(...scanAntigravitySubdirs(appData, { includeUserData: true }));
      raw.push(...scanAntigravitySubdirs(localAppData, { includeUserData: true }));
      raw.push(...scanAntigravitySubdirs(join(appData, 'Google'), { includeUserData: true }));
      raw.push(...scanAntigravitySubdirs(join(localAppData, 'Google'), { includeUserData: true }));
    }
  } else {
    const xdg = String(env?.XDG_CONFIG_HOME || '').trim() || join(home, '.config');
    raw.push(join(xdg, 'Antigravity', 'DevToolsActivePort'));
    raw.push(join(xdg, 'Google', 'Antigravity', 'DevToolsActivePort'));
    if (scanDisk) {
      raw.push(...scanAntigravitySubdirs(xdg));
      raw.push(...scanAntigravitySubdirs(join(xdg, 'Google')));
    }
  }

  if (agyEnvDir) {
    raw.push(join(resolve(agyEnvDir), 'DevToolsActivePort'));
  }
  raw.push(join(home, '.gemini', 'antigravity', 'DevToolsActivePort'));

  const seen = new Set();
  const out = [];
  for (const p of raw) {
    if (!p) continue;
    const key = platform === 'win32' ? p.toLowerCase() : p;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

export function readActivePortFromFile(portFile) {
  if (!portFile || !existsSync(portFile)) return null;
  try {
    const content = readFileSync(portFile, 'utf8').replace(/^\uFEFF/, '');
    const first = content.split(/\r?\n/)[0]?.trim();
    const port = Number(first);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

export function isSupportedTargetUrl(url) {
  const s = String(url || '').trim();
  if (!s) return false;
  if (/^(?:devtools|data|about|chrome|chrome-extension|edge|javascript):/i.test(s)) {
    return false;
  }
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i.test(s)) {
    return true;
  }
  if (/^(?:vscode-file|app):\/\//i.test(s)) {
    return true;
  }
  if (/^file:\/\/\/.*(?:antigravity|workbench|index\.html)/i.test(s)) {
    return true;
  }
  return false;
}

function sanitizeTargetUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^data:/i.test(s)) return 'data:...';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return `${u.origin}${u.pathname}`;
    }
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 120);
  } catch {
    return s.slice(0, 120);
  }
}

export function normalizeLoopbackWsUrl(wsUrl, preferredHost = '127.0.0.1') {
  try {
    const parsed = new URL(wsUrl);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return wsUrl;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost') {
      parsed.hostname = preferredHost === '::1' ? '[::1]' : '127.0.0.1';
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return wsUrl;
  }
}

function httpGetLoopbackJson(host, port, path, timeoutMs = 2000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path,
        method: 'GET',
        headers: {
          Host: `${host === '::1' ? '[::1]' : host}:${port}`,
          Accept: 'application/json',
          Connection: 'close',
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
            rejectPromise(new Error(`HTTP ${res.statusCode || 0}`));
            return;
          }
          try {
            resolvePromise(text ? JSON.parse(text) : null);
          } catch (err) {
            rejectPromise(new Error(`Invalid JSON: ${err?.message || 'parse_error'}`));
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Loopback HTTP timeout (${timeoutMs}ms)`));
    });
    req.on('error', (err) => rejectPromise(err));
    req.end();
  });
}

async function fetchLoopbackJsonWithFallback(port, path, timeoutMs = 2000) {
  const hosts = ['127.0.0.1', '::1'];
  let lastErr = null;
  for (const host of hosts) {
    try {
      const data = await httpGetLoopbackJson(host, port, path, timeoutMs);
      return { host, data };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('loopback_http_failed');
}

async function isAntigravityOrElectronEndpoint(port) {
  try {
    const { data } = await fetchLoopbackJsonWithFallback(port, '/json/version', 1200);
    if (!data || typeof data !== 'object') return false;
    const ua = `${data.Browser || ''} ${data['User-Agent'] || ''}`;
    return /(?:antigravity|electron)/i.test(ua);
  } catch {
    return false;
  }
}

async function listMainPageTargets(port) {
  const { host, data: targets } = await fetchLoopbackJsonWithFallback(port, '/json/list', 2000);
  if (!Array.isArray(targets)) {
    return { host, targets: [], seenUrls: [] };
  }

  const out = [];
  const seenUrls = [];
  for (const t of targets) {
    if (!t || t.type !== 'page' || typeof t.webSocketDebuggerUrl !== 'string') continue;
    const url = String(t.url || '');
    if (seenUrls.length < 8) {
      seenUrls.push(sanitizeTargetUrl(url));
    }
    if (!isSupportedTargetUrl(url)) continue;
    out.push({
      id: String(t.id || t.webSocketDebuggerUrl),
      wsUrl: normalizeLoopbackWsUrl(t.webSocketDebuggerUrl, host),
      url,
    });
  }
  return { host, targets: out, seenUrls };
}

function encodeClientWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || '');
  const len = payload.length;
  const mask = randomBytes(4);
  let headerLen = 2;
  if (len >= 65536) headerLen = 10;
  else if (len >= 126) headerLen = 4;

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(frame, headerLen);
  const bodyOffset = headerLen + 4;
  for (let i = 0; i < len; i++) {
    frame[bodyOffset + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * Minimal zero-dependency RFC 6455 loopback WebSocket client over `node:http`.
 * Connects straight to 127.0.0.1 / ::1 without going through system proxies.
 */
export class LoopbackWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = LoopbackWebSocket.CONNECTING;
  #socket = null;
  #req = null;
  #rxBuf = Buffer.alloc(0);
  #fragChunks = null;
  #listeners = { open: [], message: [], close: [], error: [] };
  #closed = false;

  constructor(wsUrl, { timeoutMs = 3000 } = {}) {
    const parsed = new URL(wsUrl);
    if (parsed.protocol !== 'ws:') {
      throw new Error(`Unsupported loopback WS protocol: ${parsed.protocol}`);
    }
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '');
    const lowerHost = rawHost.toLowerCase();
    if (lowerHost !== '127.0.0.1' && lowerHost !== 'localhost' && lowerHost !== '::1') {
      throw new Error(`Refusing non-loopback WS host: ${rawHost}`);
    }
    const connectHost = lowerHost === 'localhost' ? '127.0.0.1' : rawHost;
    const port = Number(parsed.port || 80);
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');

    const req = http.request({
      hostname: connectHost,
      port,
      path,
      method: 'GET',
      headers: {
        Host: `${connectHost === '::1' ? '[::1]' : connectHost}:${port}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    this.#req = req;

    const timer = setTimeout(() => {
      this.#fail(new Error('Loopback WebSocket handshake timeout'));
    }, timeoutMs);

    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      if (accept !== expectedAccept) {
        socket.destroy();
        this.#fail(new Error('Invalid Sec-WebSocket-Accept header'));
        return;
      }
      this.#socket = socket;
      this.#req = null;
      this.readyState = LoopbackWebSocket.OPEN;
      try {
        socket.setNoDelay(true);
      } catch {}

      socket.on('error', (err) => this.#fail(err));
      socket.on('close', () => this.#markClosed());
      socket.on('end', () => this.#markClosed());

      if (head && head.length > 0) {
        this.#rxBuf = Buffer.from(head);
      }
      this.#emit('open', {});
      queueMicrotask(() => {
        if (this.#closed || !this.#socket) return;
        if (this.#rxBuf.length > 0) {
          this.#drainRx();
        }
        if (!this.#closed && this.#socket) {
          this.#socket.on('data', (chunk) => this.#onData(chunk));
        }
      });
    });

    req.on('response', (res) => {
      clearTimeout(timer);
      res.resume();
      this.#fail(new Error(`Unexpected HTTP response during WS upgrade: ${res.statusCode || 0}`));
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      this.#fail(err);
    });

    req.end();
  }

  addEventListener(type, fn) {
    if (this.#listeners[type] && typeof fn === 'function') {
      this.#listeners[type].push(fn);
    }
  }

  send(text) {
    if (this.readyState !== LoopbackWebSocket.OPEN || !this.#socket) {
      throw new Error('Loopback WebSocket is not open');
    }
    const frame = encodeClientWsFrame(0x1, Buffer.from(String(text), 'utf8'));
    this.#socket.write(frame);
  }

  close() {
    if (this.#closed) return;
    if (this.readyState === LoopbackWebSocket.OPEN && this.#socket && !this.#socket.destroyed) {
      this.readyState = LoopbackWebSocket.CLOSING;
      try {
        this.#socket.write(encodeClientWsFrame(0x8, Buffer.alloc(0)));
        this.#socket.end();
      } catch {}
    } else if (this.#req) {
      try {
        this.#req.destroy();
      } catch {}
    }
    this.#markClosed();
  }

  #emit(type, ev) {
    const list = this.#listeners[type];
    if (!list || list.length === 0) return;
    for (const fn of [...list]) {
      try {
        fn(ev);
      } catch {}
    }
  }

  #fail(err) {
    if (this.#closed) return;
    this.#emit('error', err instanceof Error ? err : new Error(String(err || 'ws_error')));
    if (this.#req) {
      try {
        this.#req.destroy();
      } catch {}
      this.#req = null;
    }
    if (this.#socket && !this.#socket.destroyed) {
      try {
        this.#socket.destroy();
      } catch {}
    }
    this.#markClosed();
  }

  #markClosed() {
    if (this.#closed) return;
    this.#closed = true;
    this.readyState = LoopbackWebSocket.CLOSED;
    this.#socket = null;
    this.#req = null;
    this.#rxBuf = Buffer.alloc(0);
    this.#fragChunks = null;
    this.#emit('close', {});
  }

  #onData(chunk) {
    if (this.#closed || !chunk || chunk.length === 0) return;
    this.#rxBuf = this.#rxBuf.length > 0 ? Buffer.concat([this.#rxBuf, chunk]) : chunk;
    this.#drainRx();
  }

  #drainRx() {
    while (!this.#closed && this.#rxBuf.length >= 2) {
      const b0 = this.#rxBuf[0];
      const b1 = this.#rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.#rxBuf.length < 4) return;
        payloadLen = this.#rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.#rxBuf.length < 10) return;
        const hi = this.#rxBuf.readUInt32BE(2);
        const lo = this.#rxBuf.readUInt32BE(6);
        payloadLen = hi * 4294967296 + lo;
        offset = 10;
      }

      let maskKey = null;
      if (masked) {
        if (this.#rxBuf.length < offset + 4) return;
        maskKey = this.#rxBuf.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this.#rxBuf.length < offset + payloadLen) return;
      const payload = Buffer.from(this.#rxBuf.subarray(offset, offset + payloadLen));
      this.#rxBuf = this.#rxBuf.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        if (this.#socket && !this.#socket.destroyed && this.readyState === LoopbackWebSocket.OPEN) {
          try {
            this.#socket.write(encodeClientWsFrame(0x0a, payload));
          } catch {}
        }
        continue;
      }
      if (opcode === 0x0a) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.#fragChunks = null;
          this.#emit('message', { data: payload.toString('utf8') });
        } else {
          this.#fragChunks = [payload];
        }
      } else if (opcode === 0x0) {
        if (this.#fragChunks) {
          this.#fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(this.#fragChunks);
            this.#fragChunks = null;
            this.#emit('message', { data: full.toString('utf8') });
          }
        }
      }
    }
  }
}

class CdpSession {
  #ws = null;
  #nextId = 1;
  #pending = new Map();
  #closed = false;

  constructor(wsUrl, onClose, onEvent = null) {
    this.wsUrl = wsUrl;
    this.onClose = onClose;
    this.onEvent = onEvent;
  }

  connect() {
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let ws;
      try {
        ws = new LoopbackWebSocket(this.wsUrl, { timeoutMs: 3000 });
      } catch (err) {
        rejectPromise(err);
        return;
      }
      this.#ws = ws;
      const openTimer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        if (!settled) {
          settled = true;
          rejectPromise(new Error('CDP WebSocket open timeout'));
        }
      }, 3500);

      ws.addEventListener('open', () => {
        clearTimeout(openTimer);
        if (!settled) {
          settled = true;
          resolvePromise();
        }
      });

      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg && typeof msg.id === 'number' && this.#pending.has(msg.id)) {
          const entry = this.#pending.get(msg.id);
          this.#pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        } else if (msg && typeof msg.method === 'string') {
          try {
            this.onEvent?.(msg.method, msg.params);
          } catch {}
        }
      });

      const handleDisconnect = () => {
        clearTimeout(openTimer);
        for (const entry of this.#pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('CDP disconnected'));
        }
        this.#pending.clear();
        if (!this.#closed) {
          this.#closed = true;
          this.onClose?.();
        }
      };

      ws.addEventListener('close', () => {
        if (!settled) {
          settled = true;
          rejectPromise(new Error('CDP WebSocket closed before open'));
        }
        handleDisconnect();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(openTimer);
        if (!settled) {
          settled = true;
          rejectPromise(err instanceof Error ? err : new Error('CDP WebSocket error'));
        }
        handleDisconnect();
      });
    });
  }

  send(method, params = {}) {
    if (!this.#ws || this.#ws.readyState !== LoopbackWebSocket.OPEN) {
      return Promise.reject(new Error('CDP not open'));
    }
    const id = this.#nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectPromise(new Error(`CDP timeout: ${method}`));
      }, 4000);
      this.#pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this.#ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        rejectPromise(err);
      }
    });
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    return res?.result?.value;
  }

  close() {
    this.#closed = true;
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
    }
    this.#pending.clear();
    try {
      this.#ws?.close();
    } catch {}
  }
}

export function computeMetricsSig(metrics) {
  const baseTs = Number(metrics.lastLlmActivityMs) || Number(metrics.lastActivityMs) || 0;
  const thresholdMin =
    Number(metrics.cacheIdleThresholdMin) || getCacheIdlePolicy(metrics.model).idleMin;
  const idleMins =
    !metrics.isRunning &&
    !metrics.isPostCompactPending &&
    baseTs > 0
      ? Math.max(0, Math.floor((Date.now() - baseTs) / 60000))
      : 0;
  return JSON.stringify({
    c: metrics.conversationId,
    u: metrics.usedTokens,
    l: metrics.limitTokens,
    m: metrics.model,
    t: metrics.turns,
    s: metrics.steps,
    mt: Math.round(metrics.modelTimeSec),
    tt: Math.round(metrics.toolTimeSec),
    dt: metrics.decodeTps ? Math.round(metrics.decodeTps) : 0,
    sdt: metrics.sessionDecodeTps ? Math.round(metrics.sessionDecodeTps) : 0,
    dmc: metrics.distinctModelCount || 0,
    tot: metrics.totalTokens,
    mtok: metrics.mainTotalTokens || 0,
    sc: metrics.subagentCount || 0,
    st: metrics.subagentTotalTokens || 0,
    sr: metrics.subagentRequestCount || 0,
    lc: metrics.lastCacheTokens,
    cc: metrics.cumCacheTokens,
    r: metrics.requestCount,
    cp: metrics.compactedCount || 0,
    pcp: metrics.isPostCompactPending ? 1 : 0,
    cs: metrics.lastCacheColdReason || '',
    cms: metrics.cacheMissStreak || 0,
    cmt: metrics.cacheMissTokens || 0,
    run: metrics.isRunning ? 1 : 0,
    idle: idleMins >= thresholdMin ? idleMins : 0,
    tc: Array.isArray(metrics.topConsumers)
      ? metrics.topConsumers.map((x) => `${x.stepIndex}:${x.tokens}`)
      : [],
    b: Array.isArray(metrics.breakdown) ? metrics.breakdown.map((x) => x.tokens) : [],
  });
}

function collectPortSources(env = process.env) {
  const candidates = getDevToolsPortCandidates({ env });
  const existing = [];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const port = readActivePortFromFile(file);
    if (!port) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(file).mtimeMs || 0;
    } catch {}
    existing.push({ port, source: file, mtimeMs, isFallback: false });
  }
  existing.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const ordered = [];
  const seenPorts = new Set();

  const envPort = Number(String(env?.AGY_CTX_RING_CDP_PORT || '').trim());
  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    seenPorts.add(envPort);
    ordered.push({ port: envPort, source: 'env:AGY_CTX_RING_CDP_PORT', mtimeMs: Number.MAX_SAFE_INTEGER, isFallback: false });
  }

  for (const item of existing) {
    if (seenPorts.has(item.port)) continue;
    seenPorts.add(item.port);
    ordered.push(item);
  }

  if (ordered.length === 0) {
    for (const p of FALLBACK_DEBUG_PORTS) {
      if (!seenPorts.has(p)) {
        seenPorts.add(p);
        ordered.push({ port: p, source: `fallback:${p}`, mtimeMs: 0, isFallback: true });
      }
    }
  }

  return { candidates, ordered };
}

export function startCdpInjector({
  readMetrics,
  readRecentMetrics,
  onAction,
  statusFile = getDefaultStatusFile(),
} = {}) {
  const injectedBundle = buildInjectedScript();
  const startedAt = new Date().toISOString();

  const status = {
    version: PLUGIN_VERSION,
    pid: process.pid,
    platform: process.platform,
    nodeVersion: process.versions.node,
    startedAt,
    connected: false,
    mounted: false,
    mountedCount: 0,
    activeConversationId: '',
    activeConversationIds: [],
    windowCount: 0,
    port: null,
    host: '',
    portFile: '',
    lastError: '',
    checkedPortFiles: [],
    seenTargetUrls: [],
  };

  const entries = new Map();
  const followupTimers = new Set();
  const handledReqIds = new Map();
  const recentCompactByConv = new Map();
  let timer = null;
  let stopped = false;
  let busy = false;
  let rerunRequested = false;
  let nextDiscoverAt = 0;
  let lastStatusSig = '';

  function persistStatus(force = false) {
    if (!statusFile) return;
    const payload = {
      version: status.version,
      pid: status.pid,
      platform: status.platform,
      nodeVersion: status.nodeVersion,
      startedAt: status.startedAt,
      connected: status.connected,
      mounted: status.mounted,
      mountedCount: status.mountedCount,
      windowCount: status.windowCount,
      activeConversationCount: status.activeConversationIds.length,
      port: status.port,
      host: status.host,
      portFile: status.portFile,
      lastError: status.lastError,
      checkedPortFiles: status.checkedPortFiles.slice(0, 10),
      seenTargetUrls: status.seenTargetUrls.slice(0, 8),
    };
    const sig = JSON.stringify(payload);
    if (!force && sig === lastStatusSig) return;
    lastStatusSig = sig;
    try {
      mkdirSync(dirname(statusFile), { recursive: true });
      writeFileSync(
        statusFile,
        JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }, null, 2),
        'utf8'
      );
    } catch {}
  }

  function scheduleFollowupTicks(delaysMs = [1000, 3000, 6000, 10000]) {
    for (const ms of delaysMs) {
      const t = setTimeout(() => {
        followupTimers.delete(t);
        if (!stopped) requestImmediateTick();
      }, ms);
      followupTimers.add(t);
    }
  }

  async function handlePageAction(entry, rawPayload) {
    let req;
    try {
      req = JSON.parse(String(rawPayload || '{}'));
    } catch {
      return;
    }
    const reqId = typeof req?.reqId === 'string' ? req.reqId.trim() : '';
    const action = typeof req?.action === 'string' ? req.action : '';
    const conversationId = typeof req?.conversationId === 'string' ? req.conversationId.trim() : '';

    const now = Date.now();
    for (const [k, ts] of handledReqIds.entries()) {
      if (now - ts > ACTION_REQ_TTL_MS) handledReqIds.delete(k);
    }
    for (const [k, rec] of recentCompactByConv.entries()) {
      if (now - rec.at > COMPACT_DEDUP_WINDOW_MS) recentCompactByConv.delete(k);
    }

    if (reqId && handledReqIds.has(reqId)) {
      return;
    }
    if (reqId) handledReqIds.set(reqId, now);

    let result = { ok: false, error: 'unsupported_action' };
    if (action === 'compact' && conversationId) {
      const existing = recentCompactByConv.get(conversationId);
      if (existing && now - existing.at < COMPACT_DEDUP_WINDOW_MS) {
        try {
          const prevRes = await existing.promise;
          result = prevRes && prevRes.ok ? { ...prevRes, deduped: true } : prevRes || { ok: false, error: 'action_error' };
        } catch {
          result = { ok: false, error: 'action_error' };
        }
      } else if (typeof onAction === 'function') {
        const runPromise = (async () => {
          try {
            const res = await onAction({ action, conversationId, reqId });
            return res && typeof res === 'object' ? res : { ok: Boolean(res) };
          } catch (err) {
            return { ok: false, error: err?.message || 'action_error' };
          }
        })();
        recentCompactByConv.set(conversationId, { at: now, promise: runPromise });
        result = await runPromise;
        // Clear cooldown only if the request definitively never reached LS.
        if (
          !result.ok &&
          (result.error === 'language_server_not_found' ||
            String(result.error || '').startsWith('rpc_connect_error:'))
        ) {
          recentCompactByConv.delete(conversationId);
        }
      }
    } else if (typeof onAction === 'function') {
      try {
        const res = await onAction({ action, conversationId, reqId });
        result = res && typeof res === 'object' ? res : { ok: Boolean(res) };
      } catch (err) {
        result = { ok: false, error: err?.message || 'action_error' };
      }
    }

    if (stopped || entries.get(entry.id) !== entry) return;
    try {
      await entry.session.evalJs(
        `window.__agyCtxRing && window.__agyCtxRing.onActionResult && window.__agyCtxRing.onActionResult(${JSON.stringify({ reqId, ...result })})`
      );
    } catch {}
    if (action === 'compact' && result.ok) {
      scheduleFollowupTicks();
    }
  }

  function requestImmediateTick() {
    if (stopped) return;
    if (busy) {
      rerunRequested = true;
      return;
    }
    tick();
  }

  function closeEntry(entry) {
    if (!entry) return;
    if (entry.preloadTimer) {
      clearTimeout(entry.preloadTimer);
      entry.preloadTimer = null;
    }
    entries.delete(entry.id);
    try {
      entry.session?.close();
    } catch {}
  }

  function clearAllEntries() {
    for (const entry of [...entries.values()]) {
      closeEntry(entry);
    }
  }

  function schedulePreload(entry) {
    if (entry.preloadTimer) {
      clearTimeout(entry.preloadTimer);
      entry.preloadTimer = null;
    }
    if (typeof readRecentMetrics !== 'function') return;
    entry.preloadTimer = setTimeout(async () => {
      entry.preloadTimer = null;
      if (stopped || entries.get(entry.id) !== entry) return;
      try {
        const map = readRecentMetrics(40);
        if (stopped || entries.get(entry.id) !== entry) return;
        await entry.session.evalJs(`window.__agyCtxRing && window.__agyCtxRing.preload(${JSON.stringify(map)})`);
      } catch {}
    }, 30);
  }

  async function discoverTargets() {
    const { candidates, ordered } = collectPortSources();
    status.checkedPortFiles = candidates;

    let lastErr = '';
    let fallbackSeenUrls = [];

    for (const src of ordered) {
      if (src.isFallback) {
        const verified = await isAntigravityOrElectronEndpoint(src.port);
        if (!verified) continue;
      }
      try {
        const { host, targets, seenUrls } = await listMainPageTargets(src.port);
        if (seenUrls.length > 0 && fallbackSeenUrls.length === 0) {
          fallbackSeenUrls = seenUrls;
        }
        if (targets.length > 0) {
          return {
            ok: true,
            port: src.port,
            host,
            portFile: src.source,
            targets,
            seenUrls,
            error: '',
          };
        }
        if (!src.isFallback) {
          lastErr = `no_matching_page_targets:${src.port}`;
        }
      } catch (err) {
        if (!src.isFallback) {
          lastErr = `cdp_list_failed:${src.port}:${err?.message || 'error'}`;
        }
      }
    }

    const hadFileSource = ordered.some((s) => !s.isFallback);
    return {
      ok: false,
      port: null,
      host: '',
      portFile: '',
      targets: [],
      seenUrls: fallbackSeenUrls,
      error: lastErr || (hadFileSource ? 'cdp_endpoint_unreachable' : 'devtools_port_file_not_found'),
    };
  }

  async function ensureTargetsSynced() {
    if (entries.size > 0 && Date.now() < nextDiscoverAt) {
      return true;
    }
    if (entries.size === 0 && Date.now() < nextDiscoverAt) {
      return false;
    }

    const found = await discoverTargets();
    status.seenTargetUrls = found.seenUrls;

    if (!found.ok) {
      clearAllEntries();
      status.port = null;
      status.host = '';
      status.portFile = '';
      status.connected = false;
      status.mounted = false;
      status.mountedCount = 0;
      status.activeConversationId = '';
      status.activeConversationIds = [];
      status.windowCount = 0;
      status.lastError = found.error;
      nextDiscoverAt = Date.now() + 3000;
      persistStatus();
      return false;
    }

    status.port = found.port;
    status.host = found.host;
    status.portFile = found.portFile;
    nextDiscoverAt = Date.now() + 4500;

    const targetById = new Map(found.targets.map((t) => [t.id, t]));
    for (const [id, entry] of [...entries.entries()]) {
      const t = targetById.get(id);
      if (!t || t.wsUrl !== entry.wsUrl) {
        closeEntry(entry);
      }
    }

    let connectErr = '';
    for (const t of found.targets) {
      if (stopped) break;
      if (entries.has(t.id)) continue;

      const entry = {
        id: t.id,
        wsUrl: t.wsUrl,
        session: null,
        lastSigByConv: new Map(),
        preloadTimer: null,
      };
      const session = new CdpSession(
        t.wsUrl,
        () => {
          if (entries.get(entry.id) === entry) {
            if (entry.preloadTimer) {
              clearTimeout(entry.preloadTimer);
              entry.preloadTimer = null;
            }
            entries.delete(entry.id);
            nextDiscoverAt = 0;
          }
        },
        (method, params) => {
          if (method === 'Runtime.bindingCalled') {
            if (params?.name === '__agyCtxRingNotify') {
              requestImmediateTick();
            } else if (params?.name === '__agyCtxRingAction') {
              handlePageAction(entry, params?.payload);
            }
          }
        }
      );
      entry.session = session;
      try {
        await session.connect();
        try {
          await session.send('Runtime.enable');
          await session.send('Runtime.addBinding', { name: '__agyCtxRingNotify' });
          await session.send('Runtime.addBinding', { name: '__agyCtxRingAction' });
        } catch {}
        await session.evalJs(injectedBundle);
        entries.set(entry.id, entry);
        schedulePreload(entry);
      } catch (err) {
        connectErr = `ws_connect_failed:${err?.message || 'error'}`;
        session.close();
      }
    }

    status.lastError = entries.size > 0 ? '' : connectErr || 'no_active_cdp_sessions';
    persistStatus();
    return entries.size > 0;
  }

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      const hasTargets = await ensureTargetsSynced();
      if (!hasTargets || entries.size === 0) {
        status.connected = false;
        status.mounted = false;
        status.mountedCount = 0;
        status.activeConversationId = '';
        status.activeConversationIds = [];
        status.windowCount = 0;
        persistStatus();
        return;
      }

      let anyConnected = false;
      let anyMounted = false;
      let totalMounted = 0;
      const allConvIds = [];
      const seenConvSet = new Set();

      for (const entry of [...entries.values()]) {
        if (stopped) break;
        try {
          let ctx = await entry.session.evalJs(
            'window.__agyCtxRing ? window.__agyCtxRing.getContext() : { needBootstrap: true }'
          );
          if (!ctx || ctx.needBootstrap) {
            await entry.session.evalJs(injectedBundle);
            ctx = await entry.session.evalJs(
              'window.__agyCtxRing ? window.__agyCtxRing.getContext() : { mounted: false, mountedCount: 0, conversationId: "", conversationIds: [] }'
            );
            entry.lastSigByConv.clear();
            schedulePreload(entry);
          }

          anyConnected = true;
          const mCount = Number(ctx?.mountedCount) || (ctx?.mounted ? 1 : 0);
          totalMounted += mCount;
          if (ctx?.mounted || mCount > 0) anyMounted = true;

          const rawIds = Array.isArray(ctx?.conversationIds)
            ? ctx.conversationIds
            : (typeof ctx?.conversationId === 'string' && ctx.conversationId ? [ctx.conversationId] : []);
          const convIds = [];
          const convSet = new Set();
          for (const rawId of rawIds) {
            const cid = typeof rawId === 'string' ? rawId.trim() : '';
            if (cid && !convSet.has(cid)) {
              convSet.add(cid);
              convIds.push(cid);
              if (!seenConvSet.has(cid)) {
                seenConvSet.add(cid);
                allConvIds.push(cid);
              }
            }
          }

          for (const prevCid of [...entry.lastSigByConv.keys()]) {
            if (!convSet.has(prevCid)) {
              entry.lastSigByConv.delete(prevCid);
            }
          }

          const changedMap = Object.create(null);
          let changedCount = 0;
          for (const cid of convIds) {
            const metrics = readMetrics(cid);
            const sig = computeMetricsSig(metrics);
            if (entry.lastSigByConv.get(cid) !== sig) {
              entry.lastSigByConv.set(cid, sig);
              changedMap[cid] = metrics;
              changedCount += 1;
            }
          }

          if (changedCount > 0) {
            await entry.session.evalJs(
              `window.__agyCtxRing && window.__agyCtxRing.updateMany(${JSON.stringify(changedMap)})`
            );
          }
        } catch (err) {
          status.lastError = `cdp_tick_error:${err?.message || 'error'}`;
          closeEntry(entry);
          nextDiscoverAt = 0;
        }
      }

      status.connected = anyConnected;
      status.mounted = anyMounted;
      status.mountedCount = totalMounted;
      status.activeConversationIds = allConvIds;
      status.activeConversationId = allConvIds[0] || '';
      status.windowCount = entries.size;
      if (anyConnected) status.lastError = '';
      persistStatus();
    } finally {
      busy = false;
      if (rerunRequested && !stopped) {
        rerunRequested = false;
        tick();
      }
    }
  }

  persistStatus(true);
  timer = setInterval(tick, 1500);
  tick();

  return {
    getStatus: () => ({ ...status, activeConversationIds: [...status.activeConversationIds] }),
    stop: async ({ unmountUi = true } = {}) => {
      stopped = true;
      if (timer) clearInterval(timer);
      for (const ft of followupTimers) {
        clearTimeout(ft);
      }
      followupTimers.clear();
      for (const entry of [...entries.values()]) {
        if (entry.preloadTimer) {
          clearTimeout(entry.preloadTimer);
          entry.preloadTimer = null;
        }
        if (unmountUi) {
          try {
            await entry.session?.evalJs('window.__agyCtxRing && window.__agyCtxRing.unmount && window.__agyCtxRing.unmount()');
          } catch {}
        }
        try {
          entry.session?.close();
        } catch {}
      }
      entries.clear();
      status.connected = false;
      status.mounted = false;
      status.mountedCount = 0;
      status.activeConversationId = '';
      status.activeConversationIds = [];
      status.windowCount = 0;
      if (unmountUi) {
        persistStatus(true);
      }
    },
  };
}
