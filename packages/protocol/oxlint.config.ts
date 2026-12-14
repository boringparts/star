import lintConfiguration from "@star/tooling-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
    {
      files: ["**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@star/api",
                  "@star/api/*",
                  "@star/e2e",
                  "@star/e2e/*",
                  "@boringparts/star",
                  "@boringparts/star/*",
                  "@boringparts/star-hub",
                  "@boringparts/star-hub/*",
                ],
                message:
                  "Library package @star/protocol must not import app packages.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["src/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["node:*", "./node/**", "**/node/**"],
                message:
                  "Pure protocol modules under src/*.ts must not import Node built-ins or src/node/*.",
              },
              {
                group: [
                  "@star/api",
                  "@star/api/*",
                  "@star/e2e",
                  "@star/e2e/*",
                  "@boringparts/star",
                  "@boringparts/star/*",
                  "@boringparts/star-hub",
                  "@boringparts/star-hub/*",
                ],
                message:
                  "Library package @star/protocol must not import app packages.",
              },
            ],
          },
        ],
        "no-restricted-globals": [
          "error",
          {
            name: "Buffer",
            message:
              "Pure protocol modules under src/*.ts must not rely on Node Buffer global.",
          },
        ],
      },
    },
  ],
});
