// Client-side key storage. Every key (wallet, ML-DSA-87 owner and agent keys,
// ML-KEM-1024 + P-384 encryption key and prekeys) lives only here. There is no
// server backup: lose this file and the account and its credits are gone.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Keystore } from "./keystore-core";

export * from "./keystore-core";

export function keystoreDir(): string {
  return process.env.FOCALMESSENGER_HOME ?? join(homedir(), ".focalmessenger");
}

export function keystorePath(name: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new Error("identity name must be letters, digits, - or _");
  const path = join(keystoreDir(), `${name}.json`);
  // Identities made before the rename from message402 live in MESSAGE402_HOME or
  // ~/.message402. Keep using each one in place until it exists under the new name.
  if (!process.env.FOCALMESSENGER_HOME && !existsSync(path)) {
    const legacy = join(process.env.MESSAGE402_HOME ?? join(homedir(), ".message402"), `${name}.json`);
    if (existsSync(legacy)) return legacy;
  }
  return path;
}

export function saveKeystore(ks: Keystore, path = keystorePath(ks.name)): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  // Written next to it and then swapped in, so a crash midway can't leave the only copy of the keys cut short.
  const target = existsSync(path) ? realpathSync(path) : path;
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(ks, null, 2), { mode: 0o600 });
  renameSync(temp, target);
}

export function loadKeystore(name: string): Keystore {
  const path = keystorePath(name);
  if (!existsSync(path)) throw new Error(`no identity named "${name}" (looked in ${path}); run \`focalmessenger init ${name}\``);
  return JSON.parse(readFileSync(path, "utf8")) as Keystore;
}

export function keystoreExists(name: string): boolean {
  return existsSync(keystorePath(name));
}
