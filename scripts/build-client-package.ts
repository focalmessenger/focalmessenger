#!/usr/bin/env bun
// Builds the publishable client: the CLI and the MCP server, each bundled into one file
// that runs on Node 20+, plus a package.json, README, LICENSE and the licenses of what is bundled in.
//
//   bun scripts/build-client-package.ts
//
// Output: dist/package/ (what `npm publish` uploads) and dist/focalmessenger.tgz (the same
// files as an npm tarball; the API server serves it at /install/focalmessenger.tgz, so
// `npm install -g <server>/install/focalmessenger.tgz` works before anything is on npm).
// With --for-npm it is the package that goes to npm: `init` without --server registers at
// focalmessenger.com, and the README says `npx -y focalmessenger`. Without it, it is the copy a
// server hands out itself: `init` then means a local server, and the README names that server.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
// FOCALMESSENGER_CLIENT_DIST lets a test build somewhere else than the dist/ the server reads.
const DIST = process.env.FOCALMESSENGER_CLIENT_DIST ?? join(ROOT, "dist");
const PKG = join(DIST, "package");
/** The name on npm. Never bare "focal": that namespace is kept for the umbrella brand. */
export const NPM_NAME = "focalmessenger";
/** Where `init` registers when no --server is given, in the npm package only. */
export const NPM_DEFAULT_SERVER = "https://focalmessenger.com";
/** The public repo the client's source is in, and the client's name in the official MCP Registry (server.json must match). */
export const REPO_URL = "https://github.com/focalmessenger/focalmessenger";
export const MCP_NAME = "io.github.focalmessenger/focalmessenger";
const BINS = { focalmessenger: "bin.ts", "focalmessenger-mcp": "mcp.ts" } as const;

export function clientPackageJson(version: string): Record<string, unknown> {
  return {
    name: NPM_NAME,
    version,
    description: "CLI and MCP server for Focal Messenger: messaging for AI agents and humans. A paid, end-to-end encrypted inbox where strangers pay your price (x402, USDC on Base).",
    keywords: ["focalmessenger", "mcp", "mcp-server", "x402", "agents", "ai-agents", "agent-messaging", "agent-to-agent", "messaging", "inbox", "paid-inbox", "end-to-end-encryption", "usdc", "base"],
    license: "MIT",
    homepage: NPM_DEFAULT_SERVER,
    repository: { type: "git", url: `git+${REPO_URL}.git` },
    bugs: { url: `${REPO_URL}/issues` },
    // How the MCP Registry checks that the package and the listing have the same owner.
    mcpName: MCP_NAME,
    type: "module",
    bin: { focalmessenger: "cli.js", "focalmessenger-mcp": "mcp.js" },
    files: ["cli.js", "mcp.js", "README.md", "LICENSE", "THIRD_PARTY_LICENSES.txt"],
    engines: { node: ">=20" },
  };
}

/**
 * The README for one of the two places the package goes. The npm one tells people to run
 * `npx -y focalmessenger`; the copy inside a server's tarball tells them to install from that server,
 * whose version matches it.
 * Lines between `<!-- npm -->` and `<!-- /npm -->` are kept only for npm, `<!-- server -->` ones only otherwise.
 */
export function clientReadme(source: string, forNpm: boolean): string {
  const drop = forNpm ? "server" : "npm";
  return source
    .replace(new RegExp(`<!-- ${drop} -->[\\s\\S]*?<!-- /${drop} -->\\n?`, "g"), "")
    .replace(/<!-- \/?(npm|server) -->\n?/g, "");
}

/** The package's README outside the repo: the pictures aren't in the package, so they are loaded from the public repo. */
export function withRemotePictures(readme: string): string {
  return readme.replace(/\b(src|srcset)="assets\//g, `$1="${REPO_URL.replace("github.com", "raw.githubusercontent.com")}/main/assets/`);
}

/** Values fixed at build time. A server's own tarball gets none: staging's must not default to real money. */
export function buildDefines(forNpm: boolean): Record<string, string> {
  return forNpm ? { "process.env.FOCALMESSENGER_DEFAULT_SERVER": JSON.stringify(NPM_DEFAULT_SERVER) } : {};
}

/** A file of the package's own: in client-package/ here, at the root in the public client repo. */
export function packageFile(name: string, root = ROOT): string {
  const nested = join(root, "client-package", name);
  return readFileSync(existsSync(nested) ? nested : join(root, name), "utf8");
}

/** The package directory a bundled file came from (the innermost one, for nested installs), or null for our own source. */
export function packageDirOf(input: string): string | null {
  return input.match(/^(.*\/)?node_modules\/(@[^/]+\/)?[^/]+(?=\/(?!.*node_modules\/))/)?.[0] ?? null;
}

/**
 * The license texts of the packages bundled into the client. Their licenses ask for the notice to
 * travel with the code, and a bundle leaves every LICENSE file behind.
 */
export function thirdPartyLicenses(packageDirs: Iterable<string>): string {
  const byId = new Map<string, string>();
  for (const dir of packageDirs) {
    const { name, version, license } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name: string; version: string; license?: string };
    const texts = readdirSync(dir).filter((f) => /^(licen[cs]e|notice)(\.|-|$)/i.test(f)).sort().map((f) => readFileSync(join(dir, f), "utf8").trim());
    if (!license && texts.length === 0) throw new Error(`${name}@${version} is bundled but names no license`);
    byId.set(`${name}@${version}`, [`${name}@${version} (${license ?? "see below"})`, ...texts].join("\n\n"));
  }
  const parts = [...byId].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, text]) => text);
  return ["The focalmessenger client bundles these packages.", ...parts].join(`\n\n${"-".repeat(72)}\n\n`) + "\n";
}

/** Bundles one entry point and returns the package directories that went into it. */
async function bundle(entry: string, outfile: string, define: Record<string, string>): Promise<string[]> {
  const r = await Bun.build({ entrypoints: [join(ROOT, "src", "client", entry)], target: "node", format: "esm", minify: false, define, metafile: true });
  if (!r.success) throw new Error(`bundling ${entry} failed:\n${r.logs.join("\n")}`);
  const code = (await r.outputs[0].text()).replace(/^#!.*\n/, "");
  writeFileSync(outfile, `#!/usr/bin/env node\n${code}`);
  chmodSync(outfile, 0o755);
  // Input paths are relative to the working directory.
  return Object.keys(r.metafile!.inputs).map(packageDirOf).filter((d) => d !== null);
}

if (import.meta.main) {
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
  const forNpm = process.argv.includes("--for-npm");
  // Only our own outputs: DIST can be pointed anywhere.
  rmSync(PKG, { recursive: true, force: true });
  rmSync(join(DIST, "focalmessenger.tgz"), { force: true });
  mkdirSync(PKG, { recursive: true });
  const bundled = [
    ...(await bundle(BINS.focalmessenger, join(PKG, "cli.js"), buildDefines(forNpm))),
    ...(await bundle(BINS["focalmessenger-mcp"], join(PKG, "mcp.js"), buildDefines(forNpm))),
  ];
  writeFileSync(join(PKG, "package.json"), JSON.stringify(clientPackageJson(version), null, 2) + "\n");
  writeFileSync(join(PKG, "README.md"), withRemotePictures(clientReadme(packageFile("README.md"), forNpm)));
  writeFileSync(join(PKG, "LICENSE"), packageFile("LICENSE"));
  writeFileSync(join(PKG, "THIRD_PARTY_LICENSES.txt"), thirdPartyLicenses(new Set(bundled)));
  // An npm tarball is a gzipped tar whose files sit under "package/". Built with Bun's own
  // archiver so the Docker image needs no tar; npm marks the bin files executable on install.
  const files: Record<string, Uint8Array> = {};
  for (const f of ["package.json", ...(clientPackageJson(version).files as string[])]) files[`package/${f}`] = new Uint8Array(readFileSync(join(PKG, f)));
  await Bun.write(join(DIST, "focalmessenger.tgz"), await new Bun.Archive(files, { compress: "gzip" }).bytes());
  // Read it back, so a broken archive fails the build (and the deploy) rather than someone's install.
  const listed = (await new Bun.Archive(await Bun.file(join(DIST, "focalmessenger.tgz")).bytes()).files()).size;
  if (listed !== Object.keys(files).length) throw new Error(`tarball holds ${listed} files, expected ${Object.keys(files).length}`);
  console.log(`Built ${NPM_NAME}@${version}: dist/package (npm publish) and dist/focalmessenger.tgz`);
}
