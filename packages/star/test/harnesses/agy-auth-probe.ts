import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import { buildIsolatedVerificationPath } from "@star/tooling-config/verification-env";

import {
  acpSessionCreateOrLoadResultSchema,
  acpSetConfigOptionResultSchema,
  extractAcpCatalogFromConfigOptions,
  findAcpConfigOption,
  parseAcpInitializeResult,
} from "../../src/adapters/acp-protocol.ts";
import { buildManagedHarnessEnv } from "../../src/adapters/env.ts";
import {
  JsonRpcProtocolError,
  JsonRpcStdioClient,
} from "../../src/adapters/jsonrpc-stdio.ts";
import { assertPinnedAgyBinary } from "../support/acp-test-env.ts";

void describe("quality:conditional authenticated agy ACP probe (no session/prompt)", () => {
  void it(
    "executes initialize -> session/new -> session/set_config_option -> session/close without session/prompt",
    { timeout: 45_000 },
    async () => {
      const agy = await assertPinnedAgyBinary();
      const scratchRoot = mkdtempSync(path.join(tmpdir(), "star-agy-probe-"));
      const probeEnv = {
        ...process.env,
        PATH: buildIsolatedVerificationPath({
          env: process.env,
          allowedHarnesses: new Set(["agy"]),
          scratchRoot,
        }),
      };
      const client = new JsonRpcStdioClient({
        command: agy.path,
        args: ["acp", "--disable-telemetry"],
        cwd: process.cwd(),
        env: buildManagedHarnessEnv(probeEnv),
      });

      let promptSent = false;
      let sessionId: string | undefined;

      try {
        const rawInit = await client.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "star-auth-probe", version: "1.0.0" },
          },
          15_000,
        );
        const init = parseAcpInitializeResult(rawInit);
        assert.equal(init.protocolVersion, 1);
        assert.equal(init.harnessVersion, pinnedHarnessVersions.agy.version);
        assert.equal(init.capabilities.supportsClose, true);

        const rawCreated = await client.request(
          "session/new",
          { cwd: process.cwd(), mcpServers: [] },
          15_000,
        );
        const created = acpSessionCreateOrLoadResultSchema.parse(rawCreated);
        assert.ok(created.sessionId !== undefined);
        sessionId = created.sessionId;

        const baseConfig = created.configOptions ?? [];
        const modelOpt = findAcpConfigOption(baseConfig, "model");
        assert.ok(modelOpt !== undefined);
        const modelOptions = modelOpt.options ?? [];
        assert.ok(modelOptions.length > 0);

        // Scan/switch models via session/set_config_option to locate one exposing an effort option
        // (supports default models like gemini-pro-orchestrator that omit thought_level).
        const perModelConfigs = new Map<string, typeof baseConfig>();
        if (modelOpt.currentValue !== undefined) {
          perModelConfigs.set(modelOpt.currentValue, baseConfig);
        }
        let effortModelValue: string | undefined = findAcpConfigOption(
          baseConfig,
          "effort",
        )?.options?.length
          ? modelOpt.currentValue
          : undefined;
        let effortOpt = findAcpConfigOption(baseConfig, "effort");
        let switchedModelViaRpc = false;

        const orderedCandidates = [
          ...modelOptions.filter((o) => o.value !== modelOpt.currentValue),
          ...modelOptions.filter((o) => o.value === modelOpt.currentValue),
        ];
        for (const candidate of orderedCandidates) {
          if (
            effortOpt !== undefined &&
            (effortOpt.options?.length ?? 0) > 0 &&
            switchedModelViaRpc
          ) {
            break;
          }
          const rawSwitched = await client.request(
            "session/set_config_option",
            {
              sessionId,
              configId: modelOpt.id,
              value: candidate.value,
            },
            15_000,
          );
          switchedModelViaRpc = true;
          const switched = acpSetConfigOptionResultSchema.parse(rawSwitched);
          perModelConfigs.set(candidate.value, switched.configOptions);
          const candidateEffort = findAcpConfigOption(
            switched.configOptions,
            "effort",
          );
          if (
            candidateEffort !== undefined &&
            (candidateEffort.options?.length ?? 0) > 0
          ) {
            effortModelValue = candidate.value;
            effortOpt = candidateEffort;
            break;
          }
        }

        assert.ok(
          effortOpt !== undefined && (effortOpt.options?.length ?? 0) > 0,
          "Expected at least one agy model advertising an effort option",
        );
        const validEffort = effortOpt.options?.[0]?.value;
        assert.ok(validEffort !== undefined);

        const updatedValidRaw = await client.request(
          "session/set_config_option",
          {
            sessionId,
            configId: effortOpt.id,
            value: validEffort,
          },
          15_000,
        );
        const updatedValid =
          acpSetConfigOptionResultSchema.parse(updatedValidRaw);
        assert.equal(
          findAcpConfigOption(updatedValid.configOptions, "effort")
            ?.currentValue,
          validEffort,
        );

        let rejectedCode: number | undefined;
        let rejectedMessage = "";
        try {
          await client.request(
            "session/set_config_option",
            {
              sessionId,
              configId: effortOpt.id,
              value: "__invalid_effort_probe__",
            },
            15_000,
          );
          assert.fail(
            "Expected invalid effort selection to reject with -32602.",
          );
        } catch (error) {
          assert.ok(error instanceof JsonRpcProtocolError);
          rejectedCode = error.rpcCode;
          rejectedMessage = error.message;
        }
        assert.equal(rejectedCode, -32602);

        const models = extractAcpCatalogFromConfigOptions(
          "agy",
          baseConfig,
          perModelConfigs,
        );
        assert.equal(models.length > 0, true);

        await client.request("session/close", { sessionId }, 10_000);
        sessionId = undefined;

        process.stdout.write(
          `${JSON.stringify({
            probe: "test:agy-auth",
            role: "quality:conditional",
            harness: "agy",
            version: init.harnessVersion,
            modelsDiscovered: models.map((m) => m.model),
            testedModel: effortModelValue ?? modelOpt.currentValue,
            testedEffortSet: validEffort,
            invalidEffortErrorCode: rejectedCode,
            invalidEffortMessage: rejectedMessage,
            promptSent,
          })}\n`,
        );
      } finally {
        if (sessionId !== undefined && client.isAlive) {
          await client
            .request("session/close", { sessionId }, 5_000)
            .catch(() => undefined);
        }
        await client.terminate();
        rmSync(scratchRoot, { recursive: true, force: true });
      }
    },
  );
});
