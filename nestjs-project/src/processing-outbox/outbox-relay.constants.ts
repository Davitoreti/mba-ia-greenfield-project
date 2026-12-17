export const OUTBOX_RELAY = {
  pollMs: 1000,
  leaseMs: 30000,
  retryMs: 5000,
  batchSize: 20,
} as const;
