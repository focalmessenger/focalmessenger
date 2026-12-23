// The package people install, built and started under Node with no server to talk to.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientPackageJson, MCP_NAME, packageDirOf, packageFile, thirdPartyLicenses, withRemotePictures } from "../../scripts/build-client-package";

const root = join(import.meta.dir, "..", "..");
const dist = mkdtempSync(join(tmpdir(), "fm-bundle-"));
const env = { PATH: process.env.PATH ?? "", FOCALMESSENGER_HOME: join(dist, "home") };
const pkg = (file: string) => join(dist, "package", file);

beforeAll(() => {
  const build = Bun.spawnSync(["bun", "scripts/build-client-package.ts", "--for-npm"], { cwd: root, env: { ...process.env, FOCALMESSENGER_CLIENT_DIST: dist } });
  if (build.exitCode !== 0) throw new Error(`client build failed: ${build.stderr.toString()}`);
});

describe("the npm package", () => {
  test("holds every file it lists, with the MIT license and the bundled packages' licenses", () => {
    const json = JSON.parse(readFileSync(pkg("package.json"), "utf8")) as { files: string[]; license: string; mcpName: string; version: string };
    expect(json).toEqual(clientPackageJson(json.version) as typeof json);
    expect(json.license).toBe("MIT");
    expect(json.mcpName).toBe(MCP_NAME);
    for (const f of json.files) expect(readFileSync(pkg(f), "utf8").length).toBeGreaterThan(100);
    expect(readFileSync(pkg("LICENSE"), "utf8")).toBe(packageFile("LICENSE"));
    // The pictures are in the public repo, not in the package.
    expect(readFileSync(pkg("README.md"), "utf8")).not.toContain('="assets/');
    const notices = readFileSync(pkg("THIRD_PARTY_LICENSES.txt"), "utf8");
    for (const name of ["viem@", "@noble/post-quantum@", "@x402/core@", "zod@"]) expect(notices).toContain(name);
  });

  test("the CLI runs under Node and names the version's server", () => {
    const r = Bun.spawnSync(["node", pkg("cli.js"), "--help"], { env });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("Usage: focalmessenger");
    expect(readFileSync(pkg("cli.js"), "utf8")).toContain("https://focalmessenger.com");
  });

  test("faucet, which needs a checkout of the server, says there is no local chain", () => {
    mkdirSync(env.FOCALMESSENGER_HOME, { recursive: true });
    writeFileSync(join(env.FOCALMESSENGER_HOME, "me.json"), JSON.stringify({ name: "me", address: "0x" + "a".repeat(40) }));
    const r = Bun.spawnSync(["node", pkg("cli.js"), "--as", "me", "faucet", "--json"], { env });
    expect(JSON.parse(r.stdout.toString())).toMatchObject({ ok: false });
  });

  test("the MCP server starts with no account and lists its tools", () => {
    const line = (msg: unknown) => JSON.stringify(msg) + "\n";
    const r = Bun.spawnSync(["node", pkg("cli.js"), "mcp"], {
      env,
      stdin: new TextEncoder().encode(
        line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) +
          line({ jsonrpc: "2.0", method: "notifications/initialized" }) +
          line({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      ),
      timeout: 5_000,
    });
    const answers = r.stdout.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: number; result: { serverInfo?: { version: string }; tools?: { name: string }[] } });
    const { version } = JSON.parse(readFileSync(pkg("package.json"), "utf8")) as { version: string };
    expect(answers.find((a) => a.id === 1)?.result.serverInfo?.version).toBe(version);
    expect(answers.find((a) => a.id === 2)?.result.tools?.map((t) => t.name)).toContain("focalmessenger_send");
  }, 10_000);
});

test("withRemotePictures points pictures at the public repo and leaves other text alone", () => {
  expect(withRemotePictures('<img src="assets/a.svg"> [x](assets/b)')).toBe('<img src="https://raw.githubusercontent.com/focalmessenger/focalmessenger/main/assets/a.svg"> [x](assets/b)');
});

describe("licenses of bundled packages", () => {
  test("packageDirOf finds the innermost package, and nothing for our own files", () => {
    expect(packageDirOf("src/client/cli.ts")).toBeNull();
    expect(packageDirOf("node_modules/zod/v4/core.js")).toBe("node_modules/zod");
    expect(packageDirOf("../x/node_modules/@noble/hashes/sha2.js")).toBe("../x/node_modules/@noble/hashes");
    expect(packageDirOf("node_modules/viem/node_modules/@noble/curves/esm/a.js")).toBe("node_modules/viem/node_modules/@noble/curves");
  });

  test("one entry per package and version, and a package without a license fails the build", () => {
    const make = (dir: string, json: object, license?: string) => {
      const d = join(dist, dir);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "package.json"), JSON.stringify(json));
      if (license) writeFileSync(join(d, "LICENSE.md"), license);
      return d;
    };
    const a = make("a", { name: "a", version: "1.0.0", license: "MIT" }, "Copyright A");
    const again = make("a2", { name: "a", version: "1.0.0", license: "MIT" }, "Copyright A");
    const b = make("b", { name: "b", version: "2.0.0", license: "ISC" });
    const text = thirdPartyLicenses([b, a, again]);
    expect(text.match(/Copyright A/g)).toHaveLength(1);
    expect(text.indexOf("a@1.0.0 (MIT)")).toBeLessThan(text.indexOf("b@2.0.0 (ISC)"));
    expect(() => thirdPartyLicenses([make("c", { name: "c", version: "1.0.0" })])).toThrow("names no license");
  });
});
