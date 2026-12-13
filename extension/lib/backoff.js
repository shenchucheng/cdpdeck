export function computeBackoffMs(
  attempt,
  { baseMs = 1000, maxMs = 10000, jitterRatio = 0.2, random = Math.random } = {}
) {
  const safeAttempt = Math.max(0, Number(attempt) || 0);
  const raw = Math.min(baseMs * Math.pow(2, safeAttempt), maxMs);
  const jitter = raw * jitterRatio * (2 * random() - 1);
  return Math.max(100, Math.round(raw + jitter));
}

export function randomRangeMs(minMs, maxMs, random = Math.random) {
  return Math.round(minMs + random() * (maxMs - minMs));
}
