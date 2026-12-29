import { configDefaults, defineConfig } from "vitest/config";
import { testCapacity } from "../../scripts/vitest-capacity";

const slowTests = [
  "src/{gate,merge,review,line}/**/*.test.ts",
  "src/registry-routes.test.ts",
  "src/sessions/prepare-task.test.ts",
];

const windowsTests = [
  "src/cli-staged-update.test.ts",
  "src/**/*.win.test.ts",
];

export default defineConfig({
  plugins: [testCapacity(1)],
  test: {
    maxWorkers: 1,
    minWorkers: 1,
    projects: [
      {
        test: {
          name: "bridge",
          testTimeout: process.platform === "win32" ? 45_000 : 5_000,
          environment: "node",
          globalSetup: "./vitest.home.ts",
          include: ["src/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...slowTests, ...windowsTests],
        },
      },
      {
        test: {
          name: "slow",
          testTimeout: 60_000,
          hookTimeout: 60_000,
          environment: "node",
          globalSetup: "./vitest.home.ts",
          include: slowTests,
          exclude: [...configDefaults.exclude, ...windowsTests],
          pool: "forks",
          // Keep these files in one worker even when the full gate passes --maxWorkers=2.
          poolOptions: { forks: { singleFork: true } },
        },
      },
      {
        test: {
          name: "windows",
          testTimeout: 60_000,
          hookTimeout: 120_000,
          environment: "node",
          globalSetup: "./vitest.home.ts",
          include: windowsTests,
        },
      },
    ],
  },
});
