# Contributing

Bug reports and pull requests are welcome.

**How this repo works.** The client is developed next to the Focal Messenger server, in a private repo, and copied here for each release. Each release arrives here as one commit, the npm package is built from that commit, and a pull request is applied to the private repo first. It then shows up here with the next release, with you credited as co-author, and the pull request is closed with a link to that commit.

By opening a pull request you agree to license your change under this repo's [MIT license](LICENSE).

For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Working on it

You need [Bun](https://bun.sh) 1.4 or later, and Node 20 or later to run the built package.

```sh
bun install
bun run typecheck && bun run lint && bun test
bun run build                      # dist/package is exactly what goes to npm
node dist/package/cli.js --help
```

- `src/protocol`: message encryption, request signing, proof of work and payment addresses. The server runs the same code, so a change here can break compatibility.
- `src/client`: the SDK (`sdk.ts`), the CLI (`cli.ts`), the MCP server (`mcp.ts`) and key storage.
- `plugins/` and `.claude-plugin/`: the Claude Code and Codex plugin. These files are generated for each release from `skills/` and the version.
- `test/unit`: tests that need no server. The tests that drive this client against a real server live with the server.

To try it end to end without real money, run `init` with `--server https://sc-focalmessenger-staging.onrender.com`, which uses test USDC.
