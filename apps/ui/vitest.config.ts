import { configDefaults, defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config";

const windowsTests = ["src/styles.behavior.test.ts"];

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: "ui",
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
