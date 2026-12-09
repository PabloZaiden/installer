import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  parseExpectedSha256,
  runUpdateCommand,
  type UpdaterDependencies,
} from "../src/update";

type MockState = {
  outputs: string[];
  errors: string[];
  urls: string[];
  writes: Array<{ path: string; content: string }>;
  chmods: Array<{ path: string; mode: number }>;
  renames: Array<{ from: string; to: string }>;
  removes: string[];
};

function releaseResponse(tagName: string, assetNames: string[], prerelease = false): Response {
  return Response.json({
    tag_name: tagName,
    prerelease,
    assets: assetNames.map(name => ({
      name,
      browser_download_url: `https://downloads.example/${name}`,
    })),
  });
}

function releaseListResponse(
  releases: Array<{ tagName: string; assetNames: string[] }>,
  nextPage?: number,
): Response {
  return Response.json(releases.map(({ tagName, assetNames }) => ({
    tag_name: tagName,
    draft: false,
    prerelease: true,
    assets: assetNames.map(name => ({
      name,
      browser_download_url: `https://downloads.example/${name}`,
    })),
  })), nextPage === undefined
    ? undefined
    : {
        headers: {
          link: `<https://api.github.com/repos/pablozaiden/link/releases?per_page=100&page=${String(nextPage)}>; rel="next"`,
        },
      });
}

function binaryResponse(content = "binary"): Response {
  return new Response(content);
}

function checksumResponse(assetName: string, content = "binary"): Response {
  const hash = createHash("sha256").update(content).digest("hex");
  return new Response(`${hash}  ${assetName}\n`);
}

function createDependencies(responses: Response[], overrides: Partial<UpdaterDependencies> = {}): {
  dependencies: UpdaterDependencies;
  state: MockState;
} {
  const queuedResponses = [...responses];
  const state: MockState = {
    outputs: [],
    errors: [],
    urls: [],
    writes: [],
    chmods: [],
    renames: [],
    removes: [],
  };
  return {
    state,
    dependencies: {
      fetchFn: (async (input: string | URL | Request) => {
        state.urls.push(String(input));
        const response = queuedResponses.shift();
        if (!response) {
          throw new Error(`Unexpected fetch: ${String(input)}`);
        }
        return response;
      }) as typeof fetch,
      out: message => state.outputs.push(message),
      err: message => state.errors.push(message),
      getPlatform: () => ({ platform: "linux", arch: "x64" }),
      getExecutablePath: () => "/usr/local/bin/link-cli",
      resolveRealPath: async path => `/real${path}`,
      fileExists: async path => path !== "/real/usr/local/bin/missing-companion",
      createTempDirectory: async (targetDirectory, prefix) => `${targetDirectory}/${prefix}test`,
      writeBinary: async (path, content) => {
        state.writes.push({
          path,
          content: typeof content === "string" ? content : new TextDecoder().decode(content),
        });
      },
      chmodFile: async (path, mode) => {
        state.chmods.push({ path, mode });
      },
      renameFile: async (from, to) => {
        state.renames.push({ from, to });
      },
      removeFile: async path => {
        state.removes.push(path);
      },
      statFile: async () => ({ mode: 0o100755 }),
      ...overrides,
    },
  };
}

describe("updater library", () => {
  test.each([
    "1.2.4-main-2026-10-25-18-01-abcdef1",
    "26.1.3-05-18-01-abcdef1",
  ])("follows rolling build %s and supports an explicit return to stable", async (version) => {
    const revision = "abcdef1234567890123456789012345678901234";
    const oldVersion = "1.2.4-main-2026-10-25-18-01-fedcba9";
    const assetName = `link-cli-v${version}-linux-x64`;
    const latestResponses = () => [
      releaseResponse("latest", [assetName, `${assetName}.sha256`, "release.json"], true),
      Response.json({ schemaVersion: 1, channel: "latest", version, revision }),
    ];
    const update = createDependencies([
      ...latestResponses(),
      binaryResponse("latest-binary"),
      checksumResponse(assetName, "latest-binary"),
    ]);
    const config = {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: oldVersion,
    };
    expect(await runUpdateCommand({ checkOnly: false }, config, update.dependencies)).toBe(0);
    expect(update.state.urls[0]).toBe("https://api.github.com/repos/pablozaiden/link/releases/tags/latest");
    expect(update.state.writes[0]?.content).toBe("latest-binary");

    const current = createDependencies(latestResponses());
    expect(await runUpdateCommand({ checkOnly: true }, {
      ...config, currentVersion: version,
    }, current.dependencies)).toBe(0);
    expect(current.state.outputs).toContain(`link-cli ${version} is up to date.`);
    expect(current.state.urls[0]).toBe("https://api.github.com/repos/pablozaiden/link/releases/tags/latest");
    expect(current.state.writes).toHaveLength(0);

    const stableAsset = "link-cli-v1.2.3-linux-x64";
    const stable = createDependencies([
      releaseResponse("v1.2.3", [stableAsset, `${stableAsset}.sha256`]),
      binaryResponse("stable-binary"),
      checksumResponse(stableAsset, "stable-binary"),
    ]);
    expect(await runUpdateCommand({ checkOnly: false, channel: "stable" }, {
      ...config, currentVersion: version,
    }, stable.dependencies)).toBe(0);
    expect(stable.state.urls[0]).toBe("https://api.github.com/repos/pablozaiden/link/releases/latest");
    expect(stable.state.writes[0]?.content).toBe("stable-binary");
  });

  test("checks for updates without replacing the binary", async () => {
    const { dependencies, state } = createDependencies([
      releaseResponse("v0.2.0", ["link-cli-v0.2.0-linux-x64"]),
    ]);

    await expect(runUpdateCommand({ checkOnly: true }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "0.1.0",
    }, dependencies)).resolves.toBe(0);

    expect(state.urls).toEqual(["https://api.github.com/repos/pablozaiden/link/releases/latest"]);
    expect(state.outputs).toContain("Update available: 0.1.0 -> 0.2.0");
    expect(state.renames).toHaveLength(0);
  });

  test("installs the newest prerelease when it is newer than the latest stable release", async () => {
    const assetName = "link-cli-v2.0.0-rc.1-linux-x64";
    const { dependencies, state } = createDependencies([
      releaseResponse("v1.2.3", ["link-cli-v1.2.3-linux-x64"]),
      releaseListResponse([
        { tagName: "v1.3.0-beta.1", assetNames: ["link-cli-v1.3.0-beta.1-linux-x64"] },
      ], 2),
      releaseListResponse([
        { tagName: "v2.0.0-rc.1", assetNames: [assetName, `${assetName}.sha256`] },
      ]),
      binaryResponse("new-prerelease"),
      checksumResponse(assetName, "new-prerelease"),
    ]);

    await expect(runUpdateCommand({ checkOnly: false, preRelease: true }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "1.2.3",
    }, dependencies)).resolves.toBe(0);

    expect(state.writes).toEqual([
      {
        path: expect.stringContaining(assetName),
        content: "new-prerelease",
      },
    ]);
    expect(state.renames.some(rename => rename.to === "/real/usr/local/bin/link-cli")).toBe(true);
  });

  test("does not treat a build-tagged prerelease as newer than the installed stable release", async () => {
    const stableAsset = "link-cli-v1.2.3-linux-x64";
    const { dependencies, state } = createDependencies([
      releaseResponse("v1.2.3", [stableAsset, `${stableAsset}.sha256`]),
      releaseListResponse([
        { tagName: "v1.2.3-rc.1+build.1", assetNames: ["link-cli-v1.2.3-rc.1+build.1-linux-x64"] },
      ]),
    ]);

    await expect(runUpdateCommand({ checkOnly: false, preRelease: true }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "1.2.3",
    }, dependencies)).resolves.toBe(0);

    expect(state.writes).toHaveLength(0);
    expect(state.renames).toHaveLength(0);
  });

  test("orders build-tagged prereleases by numeric SemVer identifiers", async () => {
    const assetName = "link-cli-v1.2.3-rc.10+build.1-linux-x64";
    const { dependencies, state } = createDependencies([
      releaseResponse("v1.2.2", ["link-cli-v1.2.2-linux-x64"]),
      releaseListResponse([
        {
          tagName: "v1.2.3-rc.10+build.1",
          assetNames: [assetName, `${assetName}.sha256`],
        },
        {
          tagName: "v1.2.3-rc.2+build.1",
          assetNames: ["link-cli-v1.2.3-rc.2+build.1-linux-x64"],
        },
      ]),
      binaryResponse("rc-10"),
      checksumResponse(assetName, "rc-10"),
    ]);

    await expect(runUpdateCommand({ checkOnly: false, preRelease: true }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "1.2.2",
    }, dependencies)).resolves.toBe(0);

    expect(state.writes).toEqual([
      {
        path: expect.stringContaining(assetName),
        content: "rc-10",
      },
    ]);
  });

  test("checks the selected prerelease without replacing the installed binary", async () => {
    const { dependencies, state } = createDependencies([
      releaseResponse("v1.2.3", ["link-cli-v1.2.3-linux-x64"]),
      releaseListResponse([
        { tagName: "v1.3.0-rc.1", assetNames: ["link-cli-v1.3.0-rc.1-linux-x64"] },
      ]),
    ]);

    await expect(runUpdateCommand({ checkOnly: true, preRelease: true }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "1.2.3",
    }, dependencies)).resolves.toBe(0);

    expect(state.outputs.join("\n")).toContain("1.3.0-rc.1");
    expect(state.writes).toHaveLength(0);
    expect(state.renames).toHaveLength(0);
  });

  test("installs a requested release with checksum verification", async () => {
    const assetName = "link-cli-v1.2.3-linux-x64";
    const { dependencies, state } = createDependencies([
      releaseResponse("v1.2.3", [assetName, `${assetName}.sha256`]),
      binaryResponse("new-binary"),
      checksumResponse(assetName, "new-binary"),
    ]);

    await expect(runUpdateCommand({ checkOnly: false, version: "1.2.3" }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "0.1.0",
    }, dependencies)).resolves.toBe(0);

    expect(state.urls).toEqual([
      "https://api.github.com/repos/pablozaiden/link/releases/tags/v1.2.3",
      `https://downloads.example/${assetName}`,
      `https://downloads.example/${assetName}.sha256`,
    ]);
    expect(state.writes).toEqual([
      { path: `/real/usr/local/bin/.link-cli-update-test/${assetName}`, content: "new-binary" },
    ]);
    expect(state.renames).toEqual([
      { from: "/real/usr/local/bin/link-cli", to: "/real/usr/local/bin/.link-cli-update-test/link-cli.backup" },
      { from: `/real/usr/local/bin/.link-cli-update-test/${assetName}`, to: "/real/usr/local/bin/link-cli" },
    ]);
  });

  test("updates optional companion binaries beside the primary binary", async () => {
    const companion = "ralpher-v1.2.3-linux-x64";
    const primary = "ralpher-cli-v1.2.3-linux-x64";
    const { dependencies, state } = createDependencies([
      releaseResponse("v1.2.3", [companion, `${companion}.sha256`, primary, `${primary}.sha256`]),
      binaryResponse("server"),
      checksumResponse(companion, "server"),
      binaryResponse("cli"),
      checksumResponse(primary, "cli"),
    ], {
      getExecutablePath: () => "/usr/local/bin/ralpher-cli",
    });

    await expect(runUpdateCommand({ checkOnly: false }, {
      repository: "pablozaiden/ralpher",
      binaryName: "ralpher-cli",
      currentVersion: "1.2.2",
      companionBinaries: [{ binaryName: "ralpher" }],
    }, dependencies)).resolves.toBe(0);

    expect(state.renames
      .filter(rename => !rename.to.endsWith(".backup"))
      .map(rename => rename.to)).toEqual([
      "/real/usr/local/bin/ralpher",
      "/real/usr/local/bin/ralpher-cli",
    ]);
  });

  test("rolls back companion updates when any replacement fails", async () => {
    const companion = "ralpher-v1.2.3-linux-x64";
    const primary = "ralpher-cli-v1.2.3-linux-x64";
    const { dependencies, state } = createDependencies([
      releaseResponse("v1.2.3", [companion, `${companion}.sha256`, primary, `${primary}.sha256`]),
      binaryResponse("server"),
      checksumResponse(companion, "server"),
      binaryResponse("cli"),
      checksumResponse(primary, "cli"),
    ], {
      getExecutablePath: () => "/usr/local/bin/ralpher-cli",
      renameFile: async (from, to) => {
        state.renames.push({ from, to });
        if (from.endsWith(primary)) {
          throw new Error("simulated primary replacement failure");
        }
      },
    });

    await expect(runUpdateCommand({ checkOnly: false }, {
      repository: "pablozaiden/ralpher",
      binaryName: "ralpher-cli",
      currentVersion: "1.2.2",
      companionBinaries: [{ binaryName: "ralpher" }],
    }, dependencies)).rejects.toThrow("Failed to update ralpher-cli");

    expect(state.removes).toContain("/real/usr/local/bin/ralpher");
    expect(state.renames).toContainEqual({
      from: "/real/usr/local/bin/.ralpher-cli-update-test/ralpher-cli.backup",
      to: "/real/usr/local/bin/ralpher-cli",
    });
    expect(state.renames).toContainEqual({
      from: "/real/usr/local/bin/.ralpher-cli-update-test/ralpher.backup",
      to: "/real/usr/local/bin/ralpher",
    });
    expect(state.outputs.some(output => output.startsWith("Updated "))).toBe(false);
  });

  test("rejects source-mode updates and missing required checksums", async () => {
    const assetName = "link-cli-v0.2.0-linux-x64";
    const sourceMode = createDependencies([
      releaseResponse("v0.2.0", [assetName, `${assetName}.sha256`]),
    ], {
      getExecutablePath: () => "/usr/bin/bun",
    });
    await expect(runUpdateCommand({ checkOnly: false }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "0.1.0",
    }, sourceMode.dependencies)).rejects.toThrow("only works from an installed");

    const missingChecksum = createDependencies([
      releaseResponse("v0.2.0", [assetName]),
      binaryResponse("binary"),
    ]);
    await expect(runUpdateCommand({ checkOnly: false }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "0.1.0",
    }, missingChecksum.dependencies)).rejects.toThrow("is required to verify");
  });

  test("parses checksum files", () => {
    const hash = "a".repeat(64);
    expect(parseExpectedSha256(`${hash}  link-cli-v1-linux-x64\n`, "link-cli-v1-linux-x64")).toBe(hash);
    expect(parseExpectedSha256(`${hash}\n`, "anything")).toBe(hash);
    expect(() => parseExpectedSha256("not-a-hash", "anything")).toThrow("valid SHA-256");
  });

  test("resolves per-target rolling versions from release.json and falls back when omitted", async () => {
    const linuxVersion = "26.12.3-09-18-45-abcdef1";
    const linuxRevision = "abcdef1234567890123456789012345678901234";
    const darwinVersion = "26.12.3-09-18-12-1234567";
    const darwinRevision = "1234567890123456789012345678901234567890";
    const darwinAsset = `link-cli-v${darwinVersion}-darwin-arm64`;
    const linuxAsset = `link-cli-v${linuxVersion}-linux-x64`;
    const metadata = {
      schemaVersion: 1,
      channel: "latest",
      version: linuxVersion,
      revision: linuxRevision,
      targets: {
        "linux-x64": { version: linuxVersion, revision: linuxRevision },
        "darwin-arm64": { version: darwinVersion, revision: darwinRevision },
      },
    };

    const darwinCheck = createDependencies([
      releaseResponse("latest", ["release.json", linuxAsset, `${linuxAsset}.sha256`, darwinAsset, `${darwinAsset}.sha256`], true),
      Response.json(metadata),
      binaryResponse("darwin-bin"),
      checksumResponse(darwinAsset, "darwin-bin"),
    ], {
      getPlatform: () => ({ platform: "darwin", arch: "arm64" }),
    });
    const darwinExit = await runUpdateCommand({ checkOnly: false, channel: "latest" }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: "26.12.3-08-10-00-0000000",
    }, darwinCheck.dependencies);
    expect(darwinExit).toBe(0);
    expect(darwinCheck.state.outputs.join("\n")).toContain(`-> ${darwinVersion}`);
    expect(darwinCheck.state.writes[0]?.content).toBe("darwin-bin");

    // Target absent from targets map falls back to top-level version.
    const fallbackAsset = `link-cli-v${linuxVersion}-linux-arm64`;
    const fallbackCheck = createDependencies([
      releaseResponse("latest", ["release.json", fallbackAsset, `${fallbackAsset}.sha256`], true),
      Response.json(metadata),
    ], {
      getPlatform: () => ({ platform: "linux", arch: "arm64" }),
    });
    const fallbackExit = await runUpdateCommand({ checkOnly: true, channel: "latest" }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: linuxVersion,
    }, fallbackCheck.dependencies);
    expect(fallbackExit).toBe(0);
    expect(fallbackCheck.state.outputs.join("\n")).toContain(linuxVersion);

    // Invalid target entry is rejected cleanly.
    const invalidTarget = createDependencies([
      releaseResponse("latest", ["release.json"], true),
      Response.json({
        ...metadata,
        targets: {
          "darwin-arm64": { version: "not-a-rolling-version", revision: darwinRevision },
        },
      }),
    ]);
    await expect(runUpdateCommand({ checkOnly: true, channel: "latest" }, {
      repository: "pablozaiden/link",
      binaryName: "link-cli",
      currentVersion: linuxVersion,
    }, invalidTarget.dependencies)).rejects.toThrow("Invalid latest build version or revision for target darwin-arm64");
  });
});
