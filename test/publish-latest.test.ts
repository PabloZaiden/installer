import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type WorkflowStep = { name?: string; env?: Record<string, string>; run?: string };
const workflow = Bun.YAML.parse(await Bun.file(".github/workflows/reusable-binary-release.yml").text()) as {
  jobs: { "publish-release-assets": { steps: WorkflowStep[] } };
};
const publishStep = workflow.jobs["publish-release-assets"].steps.find(
  (step) => step.name === "Publish release assets",
)!;

interface FixtureOptions {
  hasLatestRelease: boolean;
  previousReleaseJson?: string;
  existingAssets?: Array<{ id: number; name: string }>;
  compareStatus?: string;
  githubSha: string;
  version: string;
  targets?: Array<{ os: string; target: string; bun_target: string }>;
}

function runPublish(options: FixtureOptions) {
  const root = mkdtempSync(join(tmpdir(), "publish-latest-"));
  const binDir = join(root, "bin");
  const workDir = join(root, "work");
  const runnerTemp = join(root, "temp");
  const stateDir = join(root, "state");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(workDir, "dist", "release-assets"), { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const targets = options.targets ?? [
    { os: "ubuntu-latest", target: "linux-x64", bun_target: "bun-linux-x64" },
  ];
  for (const target of targets) {
    const assetName = `tool-v${options.version}-${target.target}`;
    writeFileSync(join(workDir, "dist", "release-assets", assetName), "binary");
    writeFileSync(join(workDir, "dist", "release-assets", `${assetName}.sha256`), "checksum");
  }

  writeFileSync(
    join(stateDir, "config.json"),
    JSON.stringify({
      hasLatestRelease: options.hasLatestRelease,
      previousReleaseJson: options.previousReleaseJson ?? null,
      assets: options.existingAssets ?? [],
      compareStatus: options.compareStatus ?? "ahead",
    }),
  );
  writeFileSync(join(stateDir, "calls.log"), "");

  const ghStubPath = join(binDir, "gh");
  writeFileSync(
    ghStubPath,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const stateDir = process.env.STUB_STATE_DIR!;
const configPath = join(stateDir, "config.json");
const logPath = join(stateDir, "calls.log");
const args = process.argv.slice(2);
appendFileSync(logPath, JSON.stringify(args) + "\\n");

const config = JSON.parse(readFileSync(configPath, "utf8")) as {
  hasLatestRelease: boolean;
  previousReleaseJson: string | null;
  assets: Array<{ id: number; name: string }>;
  compareStatus: string;
};

if (args[0] === "api") {
  const endpoint = args[1] ?? "";
  if (endpoint === "repos/owner/repo/releases") {
    if (config.hasLatestRelease) {
      process.stdout.write("42\\n");
    }
    process.exit(0);
  }
  if (endpoint === "repos/owner/repo/releases/tags/latest") {
    process.stdout.write(JSON.stringify({ id: 42, tag_name: "latest", assets: config.assets }));
    process.exit(0);
  }
  if (endpoint.startsWith("repos/owner/repo/compare/")) {
    process.stdout.write(config.compareStatus + "\\n");
    process.exit(0);
  }
  if (endpoint === "repos/owner/repo/git/refs/tags/latest") {
    process.stdout.write("{}");
    process.exit(0);
  }
  if (endpoint.startsWith("repos/owner/repo/releases/assets/")) {
    const id = Number(endpoint.split("/").pop());
    config.assets = config.assets.filter((asset) => asset.id !== id);
    writeFileSync(configPath, JSON.stringify(config));
    process.exit(0);
  }
  console.error("Unexpected gh api call:", args.join(" "));
  process.exit(1);
}

if (args[0] === "release" && args[1] === "create") {
  config.hasLatestRelease = true;
  writeFileSync(configPath, JSON.stringify(config));
  process.exit(0);
}

if (args[0] === "release" && args[1] === "download") {
  const outIdx = args.indexOf("--output");
  if (outIdx === -1 || config.previousReleaseJson === null) {
    console.error("Missing previous release.json");
    process.exit(1);
  }
  writeFileSync(args[outIdx + 1]!, config.previousReleaseJson);
  process.exit(0);
}

if (args[0] === "release" && args[1] === "upload") {
  let nextId = Math.max(100, ...config.assets.map((asset) => asset.id)) + 1;
  for (const arg of args.slice(3)) {
    if (arg.startsWith("--")) {
      continue;
    }
    if (arg === "owner/repo") {
      continue;
    }
    const name = basename(arg);
    if (!config.assets.some((asset) => asset.name === name)) {
      config.assets.push({ id: nextId++, name });
    }
    if (name === "release.json") {
      writeFileSync(join(stateDir, "uploaded-release.json"), readFileSync(arg, "utf8"));
    }
  }
  writeFileSync(configPath, JSON.stringify(config));
  process.exit(0);
}

if (args[0] === "release" && args[1] === "edit") {
  process.exit(0);
}

console.error("Unexpected gh call:", args.join(" "));
process.exit(1);
`,
  );
  chmodSync(ghStubPath, 0o755);

  const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", publishStep.run!], {
    cwd: workDir,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
      STUB_STATE_DIR: stateDir,
      RUNNER_TEMP: runnerTemp,
      GH_TOKEN: "test-token",
      GH_REPO: "owner/repo",
      GITHUB_SHA: options.githubSha,
      CHANNEL: "latest",
      TAG: "latest",
      VERSION: options.version,
      RETAINED_ASSET_PATTERN: "",
      TARGETS_JSON: JSON.stringify(targets),
      BINARIES_JSON: JSON.stringify([{ name: "tool" }]),
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  const calls = readFileSync(join(stateDir, "calls.log"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
  const finalConfig = JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8")) as {
    assets: Array<{ id: number; name: string }>;
  };
  let uploadedManifest: Record<string, unknown> | null = null;
  try {
    uploadedManifest = JSON.parse(readFileSync(join(stateDir, "uploaded-release.json"), "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    uploadedManifest = null;
  }

  rmSync(root, { recursive: true, force: true });

  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    calls,
    finalAssets: finalConfig.assets.map((asset) => asset.name),
    uploadedManifest,
  };
}

const REV_OLD = "1111111111111111111111111111111111111111";
const REV_NEW = "2222222222222222222222222222222222222222";

describe("Publish release assets (latest snapshot ancestry)", () => {
  test("publishes when snapshot is ahead of published latest without querying default branch HEAD", () => {
    const previous = JSON.stringify({
      schemaVersion: 1,
      channel: "latest",
      version: "26.12.1-22-05-00-1111111",
      revision: REV_OLD,
      targets: {
        "linux-x64": { version: "26.12.1-22-05-00-1111111", revision: REV_OLD },
        "darwin-arm64": { version: "26.12.1-22-05-00-1111111", revision: REV_OLD },
      },
    });
    const res = runPublish({
      hasLatestRelease: true,
      previousReleaseJson: previous,
      existingAssets: [
        { id: 1, name: "release.json" },
        { id: 2, name: "tool-v26.12.1-22-05-00-1111111-linux-x64" },
        { id: 3, name: "tool-v26.12.1-22-05-00-1111111-linux-x64.sha256" },
        { id: 4, name: "tool-v26.12.1-22-05-00-1111111-darwin-arm64" },
        { id: 5, name: "tool-v26.12.1-22-05-00-1111111-darwin-arm64.sha256" },
      ],
      compareStatus: "ahead",
      githubSha: REV_NEW,
      version: "26.12.1-22-06-00-2222222",
    });

    expect(res.stderr).toBe("");
    expect(res.exitCode).toBe(0);
    expect(res.calls.some((call) => call[1] === `repos/owner/repo/compare/${REV_OLD}...${REV_NEW}`)).toBe(true);
    expect(res.calls.some((call) => call[1] === "repos/owner/repo")).toBe(false);
    expect(res.uploadedManifest).toEqual({
      schemaVersion: 1,
      channel: "latest",
      version: "26.12.1-22-06-00-2222222",
      revision: REV_NEW,
      targets: {
        "darwin-arm64": { version: "26.12.1-22-05-00-1111111", revision: REV_OLD },
        "linux-x64": { version: "26.12.1-22-06-00-2222222", revision: REV_NEW },
      },
    });
    expect(res.finalAssets).toContain("tool-v26.12.1-22-05-00-1111111-darwin-arm64");
    expect(res.finalAssets).toContain("tool-v26.12.1-22-06-00-2222222-linux-x64");
    expect(res.finalAssets).not.toContain("tool-v26.12.1-22-05-00-1111111-linux-x64");
  });

  test("publishes without compare when rebuilding the same published revision", () => {
    const previous = JSON.stringify({
      schemaVersion: 1,
      channel: "latest",
      version: "26.12.1-22-05-00-1111111",
      revision: REV_OLD,
      targets: {
        "linux-x64": { version: "26.12.1-22-05-00-1111111", revision: REV_OLD },
      },
    });
    const res = runPublish({
      hasLatestRelease: true,
      previousReleaseJson: previous,
      existingAssets: [
        { id: 1, name: "release.json" },
        { id: 2, name: "tool-v26.12.1-22-05-00-1111111-linux-x64" },
      ],
      githubSha: REV_OLD,
      version: "26.12.1-22-05-30-1111111",
      targets: [{ os: "macos-latest", target: "darwin-arm64", bun_target: "bun-darwin-arm64" }],
    });

    expect(res.stderr).toBe("");
    expect(res.exitCode).toBe(0);
    expect(res.calls.some((call) => call[1]?.startsWith("repos/owner/repo/compare/"))).toBe(false);
    expect(res.uploadedManifest?.["targets"]).toEqual({
      "linux-x64": { version: "26.12.1-22-05-00-1111111", revision: REV_OLD },
      "darwin-arm64": { version: "26.12.1-22-05-30-1111111", revision: REV_OLD },
    });
  });

  test.each(["behind", "diverged"])("skips before uploading assets when compare status is %s", (status) => {
    const previous = JSON.stringify({
      schemaVersion: 1,
      channel: "latest",
      version: "26.12.1-22-06-00-2222222",
      revision: REV_NEW,
    });
    const res = runPublish({
      hasLatestRelease: true,
      previousReleaseJson: previous,
      existingAssets: [{ id: 1, name: "release.json" }],
      compareStatus: status,
      githubSha: REV_OLD,
      version: "26.12.1-22-05-00-1111111",
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain(`Skipping superseded main build ${REV_OLD}`);
    expect(res.calls.some((call) => call[0] === "release" && call[1] === "upload")).toBe(false);
    expect(res.uploadedManifest).toBeNull();
  });

  test("aborts before uploading assets when existing release.json is invalid", () => {
    const invalid = JSON.stringify({
      schemaVersion: 1,
      channel: "latest",
      version: "26.12.1-22-06-00-2222222",
      revision: "not-a-sha/../../oops",
    });
    const res = runPublish({
      hasLatestRelease: true,
      previousReleaseJson: invalid,
      existingAssets: [{ id: 1, name: "release.json" }],
      githubSha: REV_NEW,
      version: "26.12.1-22-06-00-2222222",
    });

    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("Existing latest release.json is invalid");
    expect(res.calls.some((call) => call[0] === "release" && call[1] === "upload")).toBe(false);
  });

  test("creates latest release and publishes when no latest release exists yet", () => {
    const res = runPublish({
      hasLatestRelease: false,
      githubSha: REV_NEW,
      version: "26.12.1-22-06-00-2222222",
    });

    expect(res.stderr).toBe("");
    expect(res.exitCode).toBe(0);
    expect(res.calls.some((call) => call[0] === "release" && call[1] === "create")).toBe(true);
    expect(res.uploadedManifest).toEqual({
      schemaVersion: 1,
      channel: "latest",
      version: "26.12.1-22-06-00-2222222",
      revision: REV_NEW,
      targets: {
        "linux-x64": { version: "26.12.1-22-06-00-2222222", revision: REV_NEW },
      },
    });
  });
});
