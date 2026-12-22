import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type WorkflowStep = { name?: string; if?: string; env?: Record<string, string>; run?: string };
const workflow = Bun.YAML.parse(await Bun.file(".github/workflows/reusable-binary-release.yml").text()) as {
  jobs: { "build-binaries": { steps: WorkflowStep[] } };
};
const steps = workflow.jobs["build-binaries"].steps;
const prepare = steps.find((step) => step.name === "Prepare macOS signing keychain")!;
const finalize = steps.find((step) => step.name === "Finalize Mac artifacts")!;

function run(script: string, env: Record<string, string>) {
  return Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", script], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("macOS finalization on Linux", () => {
  test("validates signing inputs before skipping keychain setup", () => {
    expect(prepare.if).toBe("matrix.group.sign_macos");
    const base = {
      RUNNER_OS: "Linux",
      MACOS_SIGNING_CERTIFICATE_BASE64: "",
      MACOS_SIGNING_CERTIFICATE_PASSWORD: "",
      MACOS_FINALIZE_COMMAND: "",
    };
    const unsigned = run(prepare.run!, base);
    expect(unsigned.exitCode).toBe(0);
    expect(unsigned.stdout.toString()).toContain("macOS artifacts will remain unsigned");

    for (const overrides of [
      { MACOS_FINALIZE_COMMAND: "true" },
      { MACOS_SIGNING_CERTIFICATE_BASE64: "certificate", MACOS_FINALIZE_COMMAND: "true" },
      { MACOS_SIGNING_CERTIFICATE_PASSWORD: "password", MACOS_FINALIZE_COMMAND: "true" },
    ]) {
      expect(run(prepare.run!, { ...base, ...overrides }).exitCode).not.toBe(0);
    }

    const signed = { ...base, MACOS_SIGNING_CERTIFICATE_BASE64: "certificate", MACOS_SIGNING_CERTIFICATE_PASSWORD: "password" };
    const missingFinalizer = run(prepare.run!, signed);
    expect(missingFinalizer.exitCode).not.toBe(0);
    expect(missingFinalizer.stderr.toString()).toContain("Signing macOS artifacts on non-macOS runners requires macos_finalize_command.");

    const skipped = run(prepare.run!, { ...signed, MACOS_FINALIZE_COMMAND: "true" });
    expect(skipped.exitCode).toBe(0);
    expect(skipped.stdout.toString()).toContain("Skipping macOS Keychain setup on Linux");
  });

  test("provides credentials and regenerates checksums for finalized Darwin artifacts", () => {
    expect(finalize.env?.["MACOS_SIGNING_CERTIFICATE_BASE64"]).toBe("${{ secrets.macos_signing_certificate_base64 }}");
    expect(finalize.env?.["MACOS_SIGNING_CERTIFICATE_PASSWORD"]).toBe("${{ secrets.macos_signing_certificate_password }}");
    const root = mkdtempSync(join(tmpdir(), "mac finalization "));
    try {
      const assets = join(root, "release-assets");
      mkdirSync(assets);
      writeFileSync(join(root, "targets.json"), JSON.stringify([{ target: "darwin-arm64" }, { target: "linux-x64" }]));
      writeFileSync(join(root, "binaries.json"), JSON.stringify([{ name: "tool" }]));
      const name = "tool-v1.2.3-darwin-arm64";
      const artifact = join(assets, name);
      writeFileSync(artifact, "before");
      const env = {
        RUNNER_TEMP: root,
        TAG: "v1.2.3",
        GENERATE_CHECKSUMS: "true",
        MACOS_SIGNING_CERTIFICATE_BASE64: "certificate",
        MACOS_SIGNING_CERTIFICATE_PASSWORD: "password",
        MACOS_FINALIZE_COMMAND: `test "$MACOS_SIGNING_CERTIFICATE_BASE64" = certificate
          test "$MACOS_SIGNING_CERTIFICATE_PASSWORD" = password
          test "$(printf '%s' "$MACOS_ARTIFACT_PATHS_JSON" | jq length)" = 1
          printf signed > "$(printf '%s' "$MACOS_ARTIFACT_PATHS_JSON" | jq -r '.[0]')"`,
      };
      const result = run(finalize.run!, env);
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      const hash = createHash("sha256").update("signed").digest("hex");
      expect(readFileSync(`${artifact}.sha256`, "utf8")).toBe(`${hash}  ${name}\n`);

      rmSync(`${artifact}.sha256`);
      expect(run(finalize.run!, { ...env, GENERATE_CHECKSUMS: "false" }).exitCode).toBe(0);
      expect(existsSync(`${artifact}.sha256`)).toBe(false);

      const missing = run(finalize.run!, { ...env, MACOS_FINALIZE_COMMAND: `rm -- "$(printf '%s' "$MACOS_ARTIFACT_PATHS_JSON" | jq -r '.[0]')"` });
      expect(missing.exitCode).not.toBe(0);
      expect(missing.stderr.toString()).toContain("Missing finalized Mac artifact");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
