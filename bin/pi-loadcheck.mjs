#!/usr/bin/env node
/**
 * pi-loadcheck — loads the agent's extensions through pi's own resource loader in a separate process and writes the
 * issues the TUI shows at startup ("Extension issues") to <agent-dir>/load-issues.json, so the resilience extension
 * can feed them to the agent. Run by pi-supervised.mjs in the background before pi starts; never inside pi, because
 * a second load of the same extensions would double every singleton (LSP servers, ffmpeg).
 *
 *   pi-loadcheck.mjs [cwd]
 */
import { readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = process.argv[2] || process.cwd();

function packageEntry() {
	if (process.env.PI_PKG_DIR) return join(process.env.PI_PKG_DIR, "dist", "index.js");
	const releases = join(AGENT_DIR, "install", "releases");
	const versions = readdirSync(releases).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	const latest = versions[versions.length - 1];
	return join(releases, latest, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
}

const { DefaultResourceLoader, getAgentDir } = await import(pathToFileURL(packageEntry()).href);
const loader = new DefaultResourceLoader({ cwd, agentDir: getAgentDir() });
await loader.reload();
const result = loader.getExtensions();
const toString = (e) => (typeof e === "string" ? e : `${e.path ?? "?"}: ${e.error ?? e.warning ?? JSON.stringify(e)}`);
const issues = {
	ts: new Date().toISOString(),
	cwd,
	errors: (result.errors ?? []).map(toString),
	warnings: (result.warnings ?? []).map(toString),
	extensions: (result.extensions ?? result).length,
};
writeFileSync(join(AGENT_DIR, "load-issues.json"), JSON.stringify(issues, null, 1), "utf-8");
console.log(`loadcheck: ${issues.extensions} extensions, ${issues.errors.length} errors, ${issues.warnings.length} warnings`);
