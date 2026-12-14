import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { HubPlatformCandidate } from "@star/tooling-config/hub-candidates";

import {
  makeStandaloneComposeEnv,
  verifyHubContainerIdentity,
  type HubDockerCommandRunner,
} from "./support/hub-compose.ts";

function makeCandidate(
  overrides?: Partial<HubPlatformCandidate>,
): HubPlatformCandidate {
  return {
    platform: "linux/amd64",
    os: "linux",
    architecture: "amd64",
    expectedNodeArch: "x64",
    relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
    archiveByteLength: 1024,
    archiveSha256: `sha256:${"1".repeat(64)}`,
    localTag: "star-hub-candidate:abcdef0123456789-amd64",
    imageId: `sha256:${"2".repeat(64)}`,
    platformManifestDigest: `sha256:${"3".repeat(64)}`,
    platformManifestByteLength: 512,
    ...overrides,
  };
}

void describe("Hub runtime identity and standalone compose verification", () => {
  void it("passes when container Image, OS, Node arch, package name, and version match the candidate", async () => {
    const candidate = makeCandidate();
    const runner: HubDockerCommandRunner = async (args) => {
      if (args[0] === "inspect") {
        return { exitCode: 0, stdout: `${candidate.imageId}\n`, stderr: "" };
      }
      if (args[0] === "exec") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            platform: "linux",
            arch: "x64",
            name: "@star/api",
            version: "0.1.0",
          }),
          stderr: "",
        };
      }
      throw new Error(`Unexpected docker command: ${args.join(" ")}`);
    };

    const result = await verifyHubContainerIdentity({
      instanceName: "hubA",
      containerId: "container-a",
      candidate,
      expectedProductVersion: "0.1.0",
      runDocker: runner,
    });

    assert.equal(result.instance, "hubA");
    assert.equal(result.observedImageId, candidate.imageId);
    assert.equal(result.observedNodeArch, "x64");
    assert.equal(result.observedServiceVersion, "0.1.0");
  });

  void it("fails with instance-specific diagnostics on image ID drift, architecture mismatch, OS mismatch, version mismatch, and probe failure", async () => {
    const candidate = makeCandidate();

    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubA",
          containerId: "",
          candidate,
          expectedProductVersion: "0.1.0",
        }),
      /hubA.*missing running container ID/u,
    );

    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubA",
          containerId: "container-a",
          candidate,
          expectedProductVersion: "0.1.0",
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `sha256:${"9".repeat(64)}\n`,
                stderr: "",
              };
            }
            return { exitCode: 0, stdout: "{}", stderr: "" };
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubA") &&
        err.message.includes(candidate.imageId) &&
        err.message.includes("9".repeat(64)),
    );

    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubB",
          containerId: "container-b",
          candidate,
          expectedProductVersion: "0.1.0",
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `${candidate.imageId}\n`,
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                platform: "linux",
                arch: "arm64",
                name: "@star/api",
                version: "0.1.0",
              }),
              stderr: "",
            };
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubB") &&
        err.message.includes("expected 'x64'") &&
        err.message.includes("observed 'arm64'"),
    );

    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubA",
          containerId: "container-a",
          candidate,
          expectedProductVersion: "0.1.0",
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `${candidate.imageId}\n`,
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                platform: "darwin",
                arch: "x64",
                name: "@star/api",
                version: "0.1.0",
              }),
              stderr: "",
            };
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubA") &&
        err.message.includes("expected 'linux'") &&
        err.message.includes("observed 'darwin'"),
    );

    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubB",
          containerId: "container-b",
          candidate,
          expectedProductVersion: "0.1.0",
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `${candidate.imageId}\n`,
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                platform: "linux",
                arch: "x64",
                name: "@star/api",
                version: "0.0.0",
              }),
              stderr: "",
            };
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubB") &&
        err.message.includes("expected '0.1.0'") &&
        err.message.includes("observed '0.0.0'"),
    );

    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubB",
          containerId: "container-b",
          candidate,
          expectedProductVersion: "0.1.0",
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return { exitCode: 1, stdout: "", stderr: "no such container" };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubB") &&
        err.message.includes("docker inspect failed"),
    );

    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubA",
          containerId: "container-a",
          candidate,
          expectedProductVersion: "0.1.0",
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `${candidate.imageId}\n`,
                stderr: "",
              };
            }
            return { exitCode: 0, stdout: "not-json", stderr: "" };
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubA") &&
        err.message.includes("invalid JSON"),
    );
  });

  void it("clears STAR_HUB_* overrides in makeStandaloneComposeEnv unless explicitly provided", () => {
    const previousImage = process.env.STAR_HUB_IMAGE;
    const previousToken = process.env.STAR_HUB_READ_TOKEN;
    process.env.STAR_HUB_IMAGE = "stale-image:bad";
    process.env.STAR_HUB_READ_TOKEN = "stale-token";
    try {
      const clean = makeStandaloneComposeEnv();
      assert.equal(clean.STAR_HUB_IMAGE, undefined);
      assert.equal(clean.STAR_HUB_READ_TOKEN, undefined);

      const overridden = makeStandaloneComposeEnv({
        STAR_HUB_IMAGE: "star-hub-candidate:1234567890abcdef-amd64",
      });
      assert.equal(
        overridden.STAR_HUB_IMAGE,
        "star-hub-candidate:1234567890abcdef-amd64",
      );
      assert.equal(overridden.STAR_HUB_READ_TOKEN, undefined);
    } finally {
      if (previousImage === undefined) {
        delete process.env.STAR_HUB_IMAGE;
      } else {
        process.env.STAR_HUB_IMAGE = previousImage;
      }
      if (previousToken === undefined) {
        delete process.env.STAR_HUB_READ_TOKEN;
      } else {
        process.env.STAR_HUB_READ_TOKEN = previousToken;
      }
    }
  });
});
