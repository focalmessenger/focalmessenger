#!/usr/bin/env bun
// Entry point of the `focalmessenger` command. Kept apart from cli.ts so the CLI can be
// imported (tests) and bundled for Node (scripts/build-client-package.ts) without running.
import { runCli } from "./cli";

void runCli();
