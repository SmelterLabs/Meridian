import { configDefaults, defineConfig, mergeConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import { dividedLikeElsewhere } from "../../scripts/vitest-capacity";
import viteConfig from "./vite.config";

const windowsTests = ["src/styles.behavior.test.ts"];

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      sequence: dividedLikeElsewhere(BaseSequencer),
      projects: [
        {
          extends: true,
          test: {
            name: "ui",
            // Some files check every combination of a task's state in one test: seconds of work on an idle
            // computer, and more than Vitest's own limit of 5 seconds on a busy one.
            testTimeout: 20_000,
            include: configDefaults.include,
            exclude: [...configDefaults.exclude, ...windowsTests],
          },
        },
        ...(process.platform === "win32"
          ? [
              {
                extends: true,
                test: {
                  name: "windows",
                  include: windowsTests,
                },
              },
            ]
          : []),
      ],
    },
  }),
);
