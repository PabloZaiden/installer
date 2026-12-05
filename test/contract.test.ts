import { describe, expect, test } from "bun:test";
import {
  buildReleaseAssetName,
  compareReleaseVersions,
  isRollingReleaseVersion,
  normalizeReleaseTag,
  normalizeReleaseVersion,
  resolveReleasePlatform,
} from "../src/contract";

describe("release contract", () => {
  test("normalizes release versions and tags", () => {
    expect(normalizeReleaseVersion(" v1.2.3 ")).toBe("1.2.3");
    expect(normalizeReleaseTag("1.2.3")).toBe("v1.2.3");
    expect(normalizeReleaseTag("v1.2.3")).toBe("v1.2.3");
    expect(() => normalizeReleaseVersion(" ")).toThrow("Missing release version");
  });

  test("compares semantic versions including prereleases", () => {
    expect(compareReleaseVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareReleaseVersions("1.0.1", "1.0.0")).toBeGreaterThan(0);
    expect(compareReleaseVersions("1.0.0-beta.2", "1.0.0-beta.1")).toBeGreaterThan(0);
    expect(compareReleaseVersions("1.0.0-beta.1", "1.0.0")).toBeLessThan(0);
    expect(compareReleaseVersions("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
    expect(compareReleaseVersions("1.0.0-beta.1+build.1", "1.0.0")).toBeLessThan(0);
    expect(compareReleaseVersions("1.0.0-beta.10+build.2", "1.0.0-beta.2+build.1")).toBeGreaterThan(0);
  });

  test("recognizes valid rolling timestamp boundaries", () => {
    expect(isRollingReleaseVersion("26.1.0-01-00-00-0000000")).toBe(true);
    expect(isRollingReleaseVersion("26.12.11-31-23-59-abcdef1")).toBe(true);
  });

  test.each([
    "26.0.0-01-00-00-abcdef1",
    "26.13.0-01-00-00-abcdef1",
    "26.1.0-00-00-00-abcdef1",
    "26.1.0-32-00-00-abcdef1",
    "26.1.0-01-24-00-abcdef1",
    "26.1.0-01-00-60-abcdef1",
    "26.1.0-01-00-00-abcdef",
    "26.1.0-01-00-00-abcdefg",
  ])("rejects malformed rolling version %s", (version) => {
    expect(isRollingReleaseVersion(version)).toBe(false);
  });

  test("resolves supported platforms and asset names", () => {
    expect(resolveReleasePlatform("linux", "amd64")).toEqual({ os: "linux", arch: "x64" });
    expect(resolveReleasePlatform("darwin", "arm64")).toEqual({ os: "darwin", arch: "arm64" });
    expect(buildReleaseAssetName("link-cli", "1.2.3", { os: "linux", arch: "x64" })).toBe("link-cli-v1.2.3-linux-x64");
    expect(() => resolveReleasePlatform("freebsd", "x64")).toThrow("Unsupported platform");
  });
});
