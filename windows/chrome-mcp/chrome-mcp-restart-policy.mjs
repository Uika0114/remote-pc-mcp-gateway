export const MCP_GENERIC_FAILURE_LIMIT = 3;
export const MCP_BACKEND_MISSING_CONFIRM_LIMIT = 3;
export const MCP_MANUAL_RESTART_COOLDOWN_MS = 120000;
export const MCP_IDLE_RECLAIM_PRIVATE_MB = 1536;
export const MCP_IDLE_RECLAIM_IDLE_MS = 600000;
export const MCP_IDLE_RECLAIM_COOLDOWN_MS = 1800000;

export function decideRestart(input) {
  const functional = input.functional || {};
  const backendMissingStreak = Number(input.backendMissingStreak || 0);
  if (functional.ok) return null;
  if (functional.lastErrorKind === "not-connected") {
    return `functional probe reports Not connected: ${functional.lastError}`;
  }
  if (Number(functional.consecutiveFailures || 0) >= MCP_GENERIC_FAILURE_LIMIT) {
    let reason = `functional probe failed ${functional.consecutiveFailures} consecutive times (${functional.lastErrorKind}): ${functional.lastError}`;
    if (backendMissingStreak >= MCP_BACKEND_MISSING_CONFIRM_LIMIT) {
      reason += `; backend process missing since ${input.backendMissingSince} (${backendMissingStreak} scans)`;
    }
    return reason;
  }
  return null;
}

export function decideIdleReclaim(input) {
  const gateway = input.gatewayStatus;
  const privateMB = Number(input.privateMB || 0);
  const thresholdMB = Number(input.thresholdMB ?? MCP_IDLE_RECLAIM_PRIVATE_MB);
  const idleMs = Number(input.idleMs ?? MCP_IDLE_RECLAIM_IDLE_MS);
  const cooldownMs = Number(input.cooldownMs ?? MCP_IDLE_RECLAIM_COOLDOWN_MS);
  if (gateway?.kind !== "chrome-mcp-gateway" || !gateway.connected || typeof gateway.idleMs !== "number") return null;
  if (privateMB < thresholdMB || gateway.idleMs < idleMs) return null;
  if (gateway.pendingRequests || gateway.jobs || gateway.operations?.active?.length || gateway.operations?.queued?.length) return null;
  if (input.lastRestartAttemptAt && Number(input.now) - Number(input.lastRestartAttemptAt) < cooldownMs) return null;
  return `idle reclaim: backend memory ${privateMB} MB >= ${thresholdMB} MB and idle ${Math.round(gateway.idleMs / 1000)}s`;
}

export function evaluateRestartRequest(input) {
  const cooldownMs = Number(input.cooldownMs ?? MCP_MANUAL_RESTART_COOLDOWN_MS);
  if (input.force) return { allowed: true, reason: "forced by caller" };
  if (!input.unhealthyReason) {
    return { allowed: false, reason: "chain is healthy; pass force=1 for deliberate restart." };
  }
  const sinceLast = Number(input.now) - Number(input.lastRestartAttemptAt || 0);
  if (input.lastRestartAttemptAt && sinceLast < cooldownMs) {
    return { allowed: false, reason: `restart cooldown (${Math.round(sinceLast / 1000)}s < ${Math.round(cooldownMs / 1000)}s)` };
  }
  return { allowed: true, reason: `unhealthy: ${input.unhealthyReason}` };
}
