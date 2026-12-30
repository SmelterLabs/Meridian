import { acquireCapacity } from '../shared/test-capacity.mjs';

// Admit a direct one-shot run before Vitest starts its pool. Do not hold a
// slot for an idle watch session, for one named test file, or inside a remote
// test container (where admission is managed on the remote host).
export function testCapacity(maxWorkers: number) {
  return {
    name: 'meridian-test-capacity',
    async config() {
      if (!process.env.VITEST || process.env.VITEST_POOL_ID || !process.argv.some(arg => arg === 'run' || arg === '--run')) return;
      if (process.env.MERIDIAN_IN_REMOTE_CONTAINER === '1') return;
      const files = process.argv.slice(2).filter(arg => /\.(test|spec)\.[cm]?[jt]sx?$/.test(arg));
      if (files.length !== 1) {
        const release = await acquireCapacity();
        process.once('exit', release);
      }
      const requested = Number(process.env.MERIDIAN_GATE_WORKERS || maxWorkers);
      const budget = Number(process.env.MERIDIAN_TEST_WORKERS || requested);
      return { test: { maxWorkers: Math.min(requested, budget) }, define: {} };
    },
  };
}
