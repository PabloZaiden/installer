import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const repositoryRoot = new URL("..", import.meta.url).pathname;
const installScript = join(repositoryRoot, "install.sh");

const currentOs = process.platform === "darwin" ? "darwin" : "linux";
const currentArch = process.arch === "arm64" ? "arm64" : "x64";
const currentTarget = `${currentOs}-${currentArch}`;
const unsupportedOs = currentOs === "darwin" ? "linux" : "darwin";

describe("install.sh", () => {
  test.each(["1.2.4-main-2026-10-25-18-01-abcdef1", "26.1.3-05-18-01-abcdef1"])(
    "installs the opt-in latest build %s with verified checksums", async (version) => {
    const tempDir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      const rawRoot = join(tempDir, "raw");
      const releaseRoot = join(tempDir, "release");
      const installDir = join(tempDir, "bin");
      const repo = "example/tool";
      const releaseDir = join(releaseRoot, repo, "releases", "download", "latest");
      const assetName = `tool-cli-v${version}-${currentTarget}`;
      await mkdir(join(rawRoot, repo, "main", ".github"), { recursive: true });
      await mkdir(releaseDir, { recursive: true });
      await writeFile(join(rawRoot, repo, "main", ".github", "installer.json"), JSON.stringify({
        schemaVersion: 1, binaries: [{ name: "tool-cli" }], checksums: { required: true },
      }));
      await writeFile(join(releaseDir, "release.json"), JSON.stringify({
        schemaVersion: 1, channel: "latest", version,
        revision: "abcdef1234567890123456789012345678901234",
      }));
      await writeFile(join(releaseDir, assetName), "latest-binary");
      await writeFile(join(releaseDir, `${assetName}.sha256`),
        `${createHash("sha256").update("latest-binary").digest("hex")}  ${assetName}\n`);
      const result = await Bun.$`RAW_BASE_URL=${`file://${rawRoot}`} GITHUB_RELEASE_BASE_URL=${`file://${releaseRoot}`} sh ${installScript} ${repo} --channel latest --install-dir ${installDir}`.quiet();
      expect(result.exitCode).toBe(0);
      expect(await Bun.file(join(installDir, "tool-cli")).text()).toBe("latest-binary");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("installs a manifest-defined binary from a local release fixture", async () => {
    const tempDir = await Bun.$`mktemp -d`.text().then(value => value.trim());
    const rawRoot = join(tempDir, "raw");
    const apiRoot = join(tempDir, "api");
    const releaseRoot = join(tempDir, "release");
    const installDir = join(tempDir, "bin");
    const repo = "example/tool";
    const tag = "v1.2.3";
    const assetName = `${repo}/releases/download/${tag}/tool-cli-${tag}-${currentTarget}`;
    const assetPath = join(releaseRoot, assetName);

    await mkdir(join(rawRoot, repo, "main", ".github"), { recursive: true });
    await mkdir(join(apiRoot, "repos", repo, "releases"), { recursive: true });
    await mkdir(join(releaseRoot, repo, "releases", "download", tag), { recursive: true });
    await writeFile(join(rawRoot, repo, "main", ".github", "installer.json"), JSON.stringify({
      schemaVersion: 1,
      binaries: [{ name: "tool-cli" }],
      checksums: { required: true },
    }));
    await writeFile(join(apiRoot, "repos", repo, "releases", "latest"), JSON.stringify({ tag_name: tag }));
    await writeFile(assetPath, "binary");
    await writeFile(`${assetPath}.sha256`, `${createHash("sha256").update("binary").digest("hex")}  tool-cli-${tag}-${currentTarget}\n`);

    const result = await Bun.$`RAW_BASE_URL=${`file://${rawRoot}`} GITHUB_API_BASE_URL=${`file://${apiRoot}`} GITHUB_RELEASE_BASE_URL=${`file://${releaseRoot}`} sh ${installScript} ${repo} --install-dir ${installDir}`.quiet();

    expect(result.exitCode).toBe(0);
    expect(await Bun.file(join(installDir, "tool-cli")).text()).toBe("binary");
  });

  test("passes shell syntax validation", async () => {
    const result = await Bun.$`sh -n ${installScript}`.quiet();
    expect(result.exitCode).toBe(0);
  });

  test("rejects manifests that do not include the current platform", async () => {
    const tempDir = await Bun.$`mktemp -d`.text().then(value => value.trim());
    const rawRoot = join(tempDir, "raw");
    const repo = "example/tool";

    await mkdir(join(rawRoot, repo, "main", ".github"), { recursive: true });
    await writeFile(join(rawRoot, repo, "main", ".github", "installer.json"), JSON.stringify({
      schemaVersion: 1,
      binaries: [{ name: "tool-cli" }],
      platforms: { [unsupportedOs]: [currentArch] },
    }));

    const result = await Bun.$`RAW_BASE_URL=${`file://${rawRoot}`} sh ${installScript} ${repo} --install-dir ${join(tempDir, "bin")}`.nothrow().quiet();

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`Manifest does not support platform ${currentTarget}`);
  });

  test("skips checksum download and verification when checksum policy is none", async () => {
    const tempDir = await Bun.$`mktemp -d`.text().then(value => value.trim());
    const rawRoot = join(tempDir, "raw");
    const apiRoot = join(tempDir, "api");
    const releaseRoot = join(tempDir, "release");
    const installDir = join(tempDir, "bin");
    const repo = "example/tool";
    const tag = "v1.2.3";
    const assetName = `${repo}/releases/download/${tag}/tool-cli-${tag}-${currentTarget}`;
    const assetPath = join(releaseRoot, assetName);

    await mkdir(join(rawRoot, repo, "main", ".github"), { recursive: true });
    await mkdir(join(apiRoot, "repos", repo, "releases"), { recursive: true });
    await mkdir(join(releaseRoot, repo, "releases", "download", tag), { recursive: true });
    await writeFile(join(rawRoot, repo, "main", ".github", "installer.json"), JSON.stringify({
      schemaVersion: 1,
      binaries: [{ name: "tool-cli" }],
      checksums: { required: true },
    }));
    await writeFile(join(apiRoot, "repos", repo, "releases", "latest"), JSON.stringify({ tag_name: tag }));
    await writeFile(assetPath, "binary");
    await writeFile(`${assetPath}.sha256`, `${"0".repeat(64)}  tool-cli-${tag}-${currentTarget}\n`);

    const result = await Bun.$`RAW_BASE_URL=${`file://${rawRoot}`} GITHUB_API_BASE_URL=${`file://${apiRoot}`} GITHUB_RELEASE_BASE_URL=${`file://${releaseRoot}`} sh ${installScript} ${repo} --install-dir ${installDir} --checksum none`.quiet();

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("checksum policy is none");
    expect(await Bun.file(join(installDir, "tool-cli")).text()).toBe("binary");
  });

  test("rejects unsupported installer manifest schema versions before reading fields", async () => {
    const tempDir = await Bun.$`mktemp -d`.text().then(value => value.trim());
    const rawRoot = join(tempDir, "raw");
    const repo = "example/tool";

    await mkdir(join(rawRoot, repo, "main", ".github"), { recursive: true });
    await writeFile(join(rawRoot, repo, "main", ".github", "installer.json"), JSON.stringify({
      schemaVersion: 2,
      repo: "example/other-tool",
      binaries: [{ name: "tool-cli" }],
    }));

    const result = await Bun.$`RAW_BASE_URL=${`file://${rawRoot}`} sh ${installScript} ${repo} --install-dir ${join(tempDir, "bin")}`.nothrow().quiet();

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Unsupported installer manifest schemaVersion: 2");
  });

  test.each([false, true])(
    "installs per-target latest version from release.json (pretty=%s) and falls back when target is absent",
    async (pretty) => {
      const tempDir = (await Bun.$`mktemp -d`.text()).trim();
      try {
        const rawRoot = join(tempDir, "raw");
        const releaseRoot = join(tempDir, "release");
        const installDir = join(tempDir, "bin");
        const repo = "example/tool";
        const releaseDir = join(releaseRoot, repo, "releases", "download", "latest");
        const topVersion = "26.12.3-09-18-45-abcdef1";
        const targetVersion = "26.12.3-09-18-12-1234567";
        const otherTarget = currentTarget === "linux-x64" ? "darwin-arm64" : "linux-x64";
        const targetAsset = `tool-cli-v${targetVersion}-${currentTarget}`;
        const fallbackAsset = `tool-cli-v${topVersion}-${currentTarget}`;

        await mkdir(join(rawRoot, repo, "main", ".github"), { recursive: true });
        await mkdir(releaseDir, { recursive: true });
        await writeFile(join(rawRoot, repo, "main", ".github", "installer.json"), JSON.stringify({
          schemaVersion: 1,
          binaries: [{ name: "tool-cli" }],
          checksums: { required: true },
        }));

        const targetMetadata = {
          schemaVersion: 1,
          channel: "latest",
          version: topVersion,
          revision: "abcdef1234567890123456789012345678901234",
          targets: {
            [otherTarget]: { version: topVersion, revision: "abcdef1234567890123456789012345678901234" },
            [currentTarget]: { version: targetVersion, revision: "1234567890123456789012345678901234567890" },
          },
        };
        await writeFile(
          join(releaseDir, "release.json"),
          JSON.stringify(targetMetadata, null, pretty ? 2 : undefined),
        );
        await writeFile(join(releaseDir, targetAsset), "per-target-binary");
        await writeFile(
          join(releaseDir, `${targetAsset}.sha256`),
          `${createHash("sha256").update("per-target-binary").digest("hex")}  ${targetAsset}\n`,
        );

        const targetResult = await Bun.$`RAW_BASE_URL=${`file://${rawRoot}`} GITHUB_RELEASE_BASE_URL=${`file://${releaseRoot}`} sh ${installScript} ${repo} --channel latest --install-dir ${installDir}`.quiet();
        expect(targetResult.exitCode).toBe(0);
        expect(await Bun.file(join(installDir, "tool-cli")).text()).toBe("per-target-binary");

        // When currentTarget is not in targets, fall back to top-level version (even in single-line JSON).
        const fallbackMetadata = {
          schemaVersion: 1,
          channel: "latest",
          version: topVersion,
          revision: "abcdef1234567890123456789012345678901234",
          targets: {
            [otherTarget]: { version: targetVersion, revision: "1234567890123456789012345678901234567890" },
          },
        };
        await writeFile(
          join(releaseDir, "release.json"),
          JSON.stringify(fallbackMetadata, null, pretty ? 2 : undefined),
        );
        await writeFile(join(releaseDir, fallbackAsset), "fallback-binary");
        await writeFile(
          join(releaseDir, `${fallbackAsset}.sha256`),
          `${createHash("sha256").update("fallback-binary").digest("hex")}  ${fallbackAsset}\n`,
        );

        const fallbackResult = await Bun.$`RAW_BASE_URL=${`file://${rawRoot}`} GITHUB_RELEASE_BASE_URL=${`file://${releaseRoot}`} sh ${installScript} ${repo} --channel latest --install-dir ${installDir}`.quiet();
        expect(fallbackResult.exitCode).toBe(0);
        expect(await Bun.file(join(installDir, "tool-cli")).text()).toBe("fallback-binary");
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  );
});
