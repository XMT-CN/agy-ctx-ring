/**
 * Headless background daemon for the agy-ctx-ring Antigravity plugin.
 *
 * Runs with `has_web_ui: false` (no Auxiliary Pane tab/menu entry) and mounts
 * the native-themed composer pill + click-to-open popover via runtime CDP.
 */

import { startCdpInjector } from './cdp_injector.mjs';
import { sendCompactCommand } from './ls_client.mjs';
import { readConversationMetrics, readRecentConversationMetrics } from './telemetry.mjs';

const cdp = startCdpInjector({
  readMetrics: (convId) => readConversationMetrics(convId),
  readRecentMetrics: (limit) => readRecentConversationMetrics(limit),
  onAction: async ({ action, conversationId }) => {
    if (action === 'compact') {
      return sendCompactCommand(conversationId);
    }
    return { ok: false, error: 'unknown_action' };
  },
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await cdp.stop();
  } catch {}
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGBREAK', shutdown);
process.on('uncaughtException', () => {});
process.on('unhandledRejection', () => {});
