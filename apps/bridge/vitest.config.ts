import { configDefaults, defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import { dividedLikeElsewhere, testCapacity } from "../../scripts/vitest-capacity";

const slowTests = [
  "src/{gate,merge,review,line}/**/*.test.ts",
  "src/registry-routes.test.ts",
  "src/sessions/prepare-task.test.ts",
];

const windowsTests = [
  "src/cli-staged-update.test.ts",
  "src/**/*.win.test.ts",
];

const inRemoteContainer = process.env.MERIDIAN_IN_REMOTE_CONTAINER === "1";

export default defineConfig({
  plugins: [testCapacity(1, ["bridge", "slow"])],
  test: {
    maxWorkers: inRemoteContainer ? 8 : 1,
    minWorkers: 1,
    sequence: dividedLikeElsewhere(BaseSequencer),
    projects: [
      {
        test: {
          name: "bridge",
          testTimeout: 45_000,
          environment: "node",
          globalSetup: "./vitest.home.ts",
          setupFiles: ["./vitest.wait.ts"],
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
          setupFiles: ["./vitest.wait.ts"],
          include: slowTests,
          exclude: [...configDefaults.exclude, ...windowsTests],
          pool: "forks",
          maxWorkers: 1,
          // Keep these files in one worker even when the full gate passes --maxWorkers=2 or runs with 8 workers remotely.
          poolOptions: { forks: { singleFork: true } },
        },
      },
      ...(process.platform === "win32"
        ? [
            {
              test: {
                name: "windows",
                testTimeout: 60_000,
                hookTimeout: 120_000,
                environment: "node",
                globalSetup: "./vitest.home.ts",
                setupFiles: ["./vitest.wait.ts"],
                include: windowsTests,
              },
            },
          ]
        : []),
    ],
  },
});
