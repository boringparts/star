import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  HubPlatformCandidate,
  VerifiedHubCandidates,
} from "@star/tooling-config/hub-candidates";

import {
  allocateDualHubInstanceCandidates,
  isExpectedDockerImageId,
  makeStandaloneComposeEnv,
  verifyDualHubInstanceIdentities,
  verifyHubContainerIdentity,
  type HubDockerCommandRunner,
  type HubRuntimeIdentityCheckResult,
} from "./support/hub-compose.ts";
import { assertPid1RunsHubServer } from "./support/joint-acceptance.ts";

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

function makeIdentity(
  instanceName: "hubA" | "hubB",
  candidate: HubPlatformCandidate,
  observedNodeArch: string,
): HubRuntimeIdentityCheckResult {
  return {
    instance: instanceName,
    containerId: `${instanceName}-container`,
    expectedImageId: candidate.imageId,
    observedImageId: candidate.imageId,
    expectedPlatform: candidate.platform,
    expectedNodeArch: candidate.expectedNodeArch,
    observedPlatform: "linux",
    observedNodeArch,
    expectedServiceName: "@star/api",
    observedServiceName: "@star/api",
    expectedServiceVersion: "0.1.0",
    observedServiceVersion: "0.1.0",
    platformManifestDigest: candidate.platformManifestDigest,
    localTag: candidate.localTag,
    verifiedAt: "2026-12-14T15:00:05.000Z",
  };
}

function makeExecSuccess(arch: "x64" | "arm64"): HubDockerCommandRunner {
  return async (args) => {
    if (args[0] === "exec") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          platform: "linux",
          arch,
          name: "@star/api",
          version: "0.1.0",
        }),
        stderr: "",
      };
    }
    throw new Error(`Unexpected docker command: ${args.join(" ")}`);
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

  void it("supports Docker 29 containerd ImageManifestDescriptor.Digest for single-arch and multi-arch hubA/hubB and rejects descriptor or unverified index mismatches", async () => {
    const amd64Candidate = makeCandidate({
      platform: "linux/amd64",
      architecture: "amd64",
      expectedNodeArch: "x64",
      localTag: "ghcr.io/boringparts/star-hub:0.1.0",
      imageId: `sha256:${"2".repeat(64)}`,
      platformManifestDigest: `sha256:${"3".repeat(64)}`,
    });
    const arm64Candidate = makeCandidate({
      platform: "linux/arm64",
      architecture: "arm64",
      expectedNodeArch: "arm64",
      localTag: `ghcr.io/boringparts/star-hub@sha256:${"5".repeat(64)}`,
      imageId: `sha256:${"4".repeat(64)}`,
      platformManifestDigest: `sha256:${"5".repeat(64)}`,
    });
    const multiArchIndexDigest = `sha256:${"6".repeat(64)}`;

    assert.equal(
      isExpectedDockerImageId({
        observedImageId: amd64Candidate.platformManifestDigest,
        candidate: amd64Candidate,
      }),
      true,
    );
    assert.equal(
      isExpectedDockerImageId({
        observedImageId: multiArchIndexDigest,
        candidate: amd64Candidate,
        expectedMultiArchIndexDigest: multiArchIndexDigest,
      }),
      true,
    );
    assert.equal(
      isExpectedDockerImageId({
        observedImageId: multiArchIndexDigest,
        candidate: amd64Candidate,
      }),
      false,
    );

    // Single-arch containerd inspect: .Image == platformManifestDigest, .ImageManifestDescriptor.Digest == platformManifestDigest.
    const singleArchResult = await verifyHubContainerIdentity({
      instanceName: "hubSingle",
      containerId: "container-single",
      candidate: amd64Candidate,
      expectedProductVersion: "0.1.0",
      runDocker: async (args) => {
        if (args[0] === "inspect") {
          assert.equal(
            args[2],
            "{{.Image}}|{{if .ImageManifestDescriptor}}{{.ImageManifestDescriptor.Digest}}{{end}}",
          );
          return {
            exitCode: 0,
            stdout: `${amd64Candidate.platformManifestDigest}|${amd64Candidate.platformManifestDigest}\n`,
            stderr: "",
          };
        }
        return await makeExecSuccess("x64")(args);
      },
    });
    assert.equal(singleArchResult.observedImageId, amd64Candidate.imageId);

    // verified-public dual-arch hubA (:tag): .Image == multiArchIndexDigest and ImageManifestDescriptor.Digest == amd64.platformManifestDigest.
    const hubAResult = await verifyHubContainerIdentity({
      instanceName: "hubA",
      containerId: "container-a",
      candidate: amd64Candidate,
      expectedProductVersion: "0.1.0",
      expectedMultiArchIndexDigest: multiArchIndexDigest,
      runDocker: async (args) => {
        if (args[0] === "inspect") {
          return {
            exitCode: 0,
            stdout: `${multiArchIndexDigest}|${amd64Candidate.platformManifestDigest}\n`,
            stderr: "",
          };
        }
        return await makeExecSuccess("x64")(args);
      },
    });
    assert.equal(hubAResult.observedImageId, amd64Candidate.imageId);
    assert.equal(hubAResult.observedNodeArch, "x64");

    // verified-public dual-arch hubB (@digest): .Image == arm64.platformManifestDigest and ImageManifestDescriptor.Digest == arm64.platformManifestDigest.
    const hubBResult = await verifyHubContainerIdentity({
      instanceName: "hubB",
      containerId: "container-b",
      candidate: arm64Candidate,
      expectedProductVersion: "0.1.0",
      runDocker: async (args) => {
        if (args[0] === "inspect") {
          return {
            exitCode: 0,
            stdout: `${arm64Candidate.platformManifestDigest}|${arm64Candidate.platformManifestDigest}\n`,
            stderr: "",
          };
        }
        return await makeExecSuccess("arm64")(args);
      },
    });
    assert.equal(hubBResult.observedImageId, arm64Candidate.imageId);
    assert.equal(hubBResult.observedNodeArch, "arm64");

    // Reject ImageManifestDescriptor.Digest mismatch (e.g., arm64 manifest running inside hubA).
    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubA",
          containerId: "container-a",
          candidate: amd64Candidate,
          expectedProductVersion: "0.1.0",
          expectedMultiArchIndexDigest: multiArchIndexDigest,
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `${multiArchIndexDigest}|${arm64Candidate.platformManifestDigest}\n`,
                stderr: "",
              };
            }
            return await makeExecSuccess("x64")(args);
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubA") &&
        err.message.includes(amd64Candidate.platformManifestDigest) &&
        err.message.includes(arm64Candidate.platformManifestDigest),
    );

    // Reject multi-arch index .Image when ImageManifestDescriptor.Digest is missing.
    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubA",
          containerId: "container-a",
          candidate: amd64Candidate,
          expectedProductVersion: "0.1.0",
          expectedMultiArchIndexDigest: multiArchIndexDigest,
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `${multiArchIndexDigest}|\n`,
                stderr: "",
              };
            }
            return await makeExecSuccess("x64")(args);
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubA") &&
        err.message.includes(amd64Candidate.imageId) &&
        err.message.includes(multiArchIndexDigest),
    );

    // Reject multi-arch index .Image when expectedMultiArchIndexDigest is not authorized.
    await assert.rejects(
      () =>
        verifyHubContainerIdentity({
          instanceName: "hubA",
          containerId: "container-a",
          candidate: amd64Candidate,
          expectedProductVersion: "0.1.0",
          runDocker: async (args) => {
            if (args[0] === "inspect") {
              return {
                exitCode: 0,
                stdout: `${multiArchIndexDigest}|${amd64Candidate.platformManifestDigest}\n`,
                stderr: "",
              };
            }
            return await makeExecSuccess("x64")(args);
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubA") &&
        err.message.includes(multiArchIndexDigest),
    );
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

  void it("allocates hubA=linux/amd64 and hubB=linux/arm64 in dual mode and verifies distinct runtime architectures", () => {
    const amd64Candidate = makeCandidate({
      platform: "linux/amd64",
      architecture: "amd64",
      expectedNodeArch: "x64",
      relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
      localTag: "star-hub-candidate:abcdef0123456789-amd64",
      imageId: `sha256:${"2".repeat(64)}`,
      platformManifestDigest: `sha256:${"3".repeat(64)}`,
    });
    const arm64Candidate = makeCandidate({
      platform: "linux/arm64",
      architecture: "arm64",
      expectedNodeArch: "arm64",
      relativeArchivePath: "oci/star-hub-linux-arm64.oci.tar",
      localTag: "star-hub-candidate:abcdef0123456789-arm64",
      imageId: `sha256:${"4".repeat(64)}`,
      platformManifestDigest: `sha256:${"5".repeat(64)}`,
    });

    const multiArchIndexDigest = `sha256:${"6".repeat(64)}`;
    const verifiedDual: VerifiedHubCandidates = {
      batchDir: "/tmp/star-batch",
      manifestPath: "/tmp/star-batch/hub-candidates.json",
      composePath: "/tmp/star-batch/compose/compose.yaml",
      productVersion: "0.1.0",
      platformMode: "dual",
      compose: {
        relativePath: "compose/compose.yaml",
        sha256: `sha256:${"0".repeat(64)}`,
      },
      multiArchIndexDigest,
      platforms: [
        {
          ...amd64Candidate,
          archivePath: `/tmp/star-batch/${amd64Candidate.relativeArchivePath}`,
        },
        {
          ...arm64Candidate,
          archivePath: `/tmp/star-batch/${arm64Candidate.relativeArchivePath}`,
        },
      ],
      manifest: {
        schemaVersion: 1,
        createdAt: "2026-12-14T15:00:00.000Z",
        platformMode: "dual",
        productVersion: "0.1.0",
        servicePackageName: "@star/api",
        imageRepository: "ghcr.io/boringparts/star-hub",
        compose: {
          relativePath: "compose/compose.yaml",
          sha256: `sha256:${"0".repeat(64)}`,
        },
        multiArchIndexDigest,
        platforms: [amd64Candidate, arm64Candidate],
      },
    };

    const assigned = allocateDualHubInstanceCandidates(verifiedDual);
    assert.equal(assigned.platformMode, "dual");
    assert.equal(assigned.hubA.platform, "linux/amd64");
    assert.equal(assigned.hubA.expectedNodeArch, "x64");
    assert.equal(assigned.hubB.platform, "linux/arm64");
    assert.equal(assigned.hubB.expectedNodeArch, "arm64");

    const verifiedIdentities = verifyDualHubInstanceIdentities({
      platformMode: "dual",
      expectedProductVersion: "0.1.0",
      hubA: {
        candidate: assigned.hubA,
        identity: makeIdentity("hubA", assigned.hubA, "x64"),
      },
      hubB: {
        candidate: assigned.hubB,
        identity: makeIdentity("hubB", assigned.hubB, "arm64"),
      },
    });
    assert.equal(verifiedIdentities.hubA.observedNodeArch, "x64");
    assert.equal(verifiedIdentities.hubB.observedNodeArch, "arm64");

    // Negative 1: missing linux/arm64 candidate fails explicitly naming hubB and linux/arm64.
    const missingArm64: VerifiedHubCandidates = {
      ...verifiedDual,
      platforms: [verifiedDual.platforms[0]!],
      manifest: {
        ...verifiedDual.manifest,
        platforms: [amd64Candidate],
      },
    };
    assert.throws(
      () => allocateDualHubInstanceCandidates(missingArm64),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubB") &&
        err.message.includes("linux/arm64"),
    );

    // Negative 2: both instances running x64 fails explicitly.
    assert.throws(
      () =>
        verifyDualHubInstanceIdentities({
          platformMode: "dual",
          expectedProductVersion: "0.1.0",
          hubA: {
            candidate: amd64Candidate,
            identity: makeIdentity("hubA", amd64Candidate, "x64"),
          },
          hubB: {
            candidate: { ...amd64Candidate, localTag: "hubB-x64" },
            identity: makeIdentity(
              "hubB",
              { ...amd64Candidate, localTag: "hubB-x64" },
              "x64",
            ),
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubB") &&
        err.message.includes("linux/arm64"),
    );

    // Negative 3: hubB assigned linux/arm64 but observed x64 at runtime fails explicitly.
    assert.throws(
      () =>
        verifyDualHubInstanceIdentities({
          platformMode: "dual",
          expectedProductVersion: "0.1.0",
          hubA: {
            candidate: assigned.hubA,
            identity: makeIdentity("hubA", assigned.hubA, "x64"),
          },
          hubB: {
            candidate: assigned.hubB,
            identity: makeIdentity("hubB", assigned.hubB, "x64"),
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubB") &&
        err.message.includes("linux/arm64") &&
        err.message.includes("expected 'arm64'") &&
        err.message.includes("observed 'x64'"),
    );
  });

  void it("accepts direct and QEMU binfmt PID 1 cmdlines for hub server and rejects shell or package-manager wrappers", () => {
    for (const validCmdline of [
      "node dist/server.js",
      "/usr/bin/qemu-aarch64 /usr/local/bin/node node dist/server.js",
      "/usr/bin/qemu-aarch64-static /usr/local/bin/node node dist/server.js",
      "/usr/bin/qemu-x86_64 /usr/local/bin/node node dist/server.js",
      "/usr/bin/qemu-x86_64-static /usr/bin/node node dist/server.js",
    ]) {
      assertPid1RunsHubServer(validCmdline, "hubB");
    }

    for (const invalidCmdline of [
      "",
      "/bin/sh -c node dist/server.js",
      "sh -c 'node dist/server.js'",
      "npm start",
      "pnpm start",
      "/usr/bin/qemu-aarch64 /bin/sh /bin/sh -c node dist/server.js",
      "/usr/bin/qemu-aarch64 /usr/local/bin/node node dist/server.js --extra",
    ]) {
      assert.throws(
        () => assertPid1RunsHubServer(invalidCmdline, "hubB"),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("hubB") &&
          err.message.includes("node dist/server.js"),
      );
    }
  });
});
