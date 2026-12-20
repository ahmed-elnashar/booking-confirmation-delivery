// Fixed secrets for unit and integration tests, so no test leans on the demo values or on the
// developer's shell. The e2e stack makes random ones per run instead (test/e2e/stack.ts).
export const TEST_SECRETS = {
  WEBHOOK_SECRET: 'test-webhook-secret',
  ACK_SECRET: 'test-ack-secret',
  OPS_TOKEN: 'test-ops-token',
};
