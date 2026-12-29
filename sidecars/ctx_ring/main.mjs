/**
 * Headless background daemon for the agy-ctx-ring Antigravity plugin.
 *
 * Runs with `has_web_ui: false` (no Auxiliary Pane tab/menu entry) and mounts
 * the native-themed composer pill + click-to-open popover via runtime CDP.
 */

import { createSingleInstanceGuard, startCdpInjector } from './cdp_injector.mjs';
import { sendCompactCommand } from './ls_client.mjs';
import { readConversationMetrics, readRecentConversationMetrics } from './telemetry.mjs';

let shuttingDown = false;
let cdp = null;

const instanceGuard = createSingleInstanceGuard({
  onSuperseded: () => {
    // Another newer sidecar took over or parent died: exit without unmounting page UI.
    shutdown({ unmountUi: false });
  },
});

cdp = startCdpInjector({
  readMetrics: (convId) => readConversationMetrics(convId),
  readRecentMetrics: (limit) => readRecentConversationMetrics(limit),
  onAction: async ({ action, conversationId, reqId }) => {
    if (action === 'compact') {
      return sendCompactCommand(conversationId, { reqId });
    }
    return { ok: false, error: 'unknown_action' };
  },
});

const shutdown = async ({ unmountUi = true } = {}) => {
  if (shuttingDown) return;
  shuttingDown = true;
  const keepUi = !unmountUi || !instanceGuard.isOwner();
  instanceGuard.release();
  try {
    await cdp?.stop({ unmountUi: !keepUi });
  } catch {}
  process.exit(0);
};

process.on('SIGINT', () => shutdown({ unmountUi: true }));
process.on('SIGTERM', () => shutdown({ unmountUi: true }));
process.on('SIGBREAK', () => shutdown({ unmountUi: true }));
process.on('uncaughtException', () => {});
process.on('unhandledRejection', () => {});
