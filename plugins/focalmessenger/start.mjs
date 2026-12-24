// Starts the Focal Messenger MCP server from this folder instead of the project that is open: inside
// a project, npx can run that project's own programs, and a fake client could take the wallet keys.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const server = spawn(windows ? "npx.cmd" : "npx", ["-y","focalmessenger@0.1.2","mcp"], {
  cwd: fileURLToPath(new URL(".", import.meta.url)),
  stdio: "inherit",
  shell: windows, // Node only runs .cmd files through a shell
});
server.on("error", (err) => {
  console.error(`could not start npx: ${err.message}`);
  process.exit(1);
});
server.on("exit", (code) => process.exit(code ?? 1));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => server.kill(signal));
