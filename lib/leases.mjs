/**
 * Which leases still stand for someone.
 *
 * A lease file outlives the session that wrote it: nothing runs when a terminal
 * closes. Counting every file as a holder made `effigy down` refuse over sessions
 * that ended days ago, and the only way past was `--force`, the one command that
 * is not supposed to be routine. So a lease is judged by evidence:
 *
 *   self       this session's own
 *   live       its tab exists and a command used it within the TTL
 *   abandoned  its tab exists, but nothing has used it for longer than the TTL
 *   gone       its tab no longer exists (closed, or the window was restarted)
 *
 * Only `live` leases block `down` and `hand`.
 */
export const LEASE_TTL_MS = 24 * 3_600_000;

export const classifyLeases = (leases, liveTargetIds, { self, now = Date.now(), ttlMs = LEASE_TTL_MS } = {}) =>
  leases.map((l) => {
    const stamp = new Date(l.usedAt ?? l.claimedAt ?? 0).getTime();
    const idleMs = Number.isFinite(stamp) && stamp > 0 ? Math.max(0, now - stamp) : Infinity;
    const state =
      l.key === self ? "self" : !liveTargetIds.has(l.targetId) ? "gone" : idleMs > ttlMs ? "abandoned" : "live";
    return { ...l, state, idleMs };
  });

/** "3m", "5h", "8d": how long since a lease was last used. */
export const idleLabel = (ms) => {
  if (!Number.isFinite(ms)) return "unknown";
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
};
