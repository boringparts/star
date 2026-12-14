import lintConfiguration from "@star/tooling-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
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
