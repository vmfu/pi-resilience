#!/usr/bin/env node
/**
 * pi-supervised — keeps pi alive through crashes and reopens the crashed session in the same terminal.
 *
 *   pi-supervised.mjs [pi args...]   run pi through the managed launcher; when pi dies from a crash (exit code 1
 *                                    plus a fresh record in <agent-dir>/crashes.json) wait PAUSE_S seconds and run
 *                                    `pi --session <file>` with the session file from that record, or `pi --continue`
 *                                    when the record has none. Never `pi -r`: that opens a picker and waits.
 *   pi-supervised.mjs --selftest     exercise the decision logic without pi.
 *
 * Limits: at most PI_SUPERVISOR_MAX restarts (default 3) within 10 minutes; then it stops and leaves a message.
 * Env: PI_LAUNCHER (default <agent-dir>/bin/pi.cmd), PI_SUPERVISOR_MAX, PI_SUPERVISOR_PAUSE, PI_SUPERVISED (set by
 * the supervisor itself to prevent nesting). Log: <agent-dir>/supervisor.log.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The agent dir is where this script lives (<agent-dir>/bin/), unless the environment already says so.
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(dirname(fileURLToPath(import.meta.url)), "..");
const CRASH_FILE = join(AGENT_DIR, "crashes.json");
const LOG_FILE = join(AGENT_DIR, "supervisor.log");
const LAUNCHER = process.env.PI_LAUNCHER || join(AGENT_DIR, "bin", "pi.cmd");
const MAX_RESTARTS = Math.max(0, Number(process.env.PI_SUPERVISOR_MAX ?? 3));
const WINDOW_MS = 10 * 60 * 1000;
const PAUSE_S = Math.max(1, Number(process.env.PI_SUPERVISOR_PAUSE ?? 3));

const log = (line) => {
	try {
		appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
	} catch {
		/* logging must never block */
	}
};
const crashMtime = () => {
	try {
		return statSync(CRASH_FILE).mtimeMs;
	} catch {
		return 0;
	}
};
const quote = (arg) => (/[\s"^&|<>()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg);

/** The crashed session exactly: `--session <file>` from the freshest crash record; `--continue` when unknown. */
function resumeArgs(file = CRASH_FILE) {
	try {
		const records = JSON.parse(readFileSync(file, "utf8"));
		const latest = Array.isArray(records) ? records[records.length - 1] : null;
		if (latest && typeof latest.sessionFile === "string" && latest.sessionFile) return ["--session", latest.sessionFile];
	} catch {
		/* fall through */
	}
	return ["--continue"];
}

function runPi(argv) {
	return new Promise((resolve) => {
		const child = spawn(LAUNCHER, argv.map(quote), { stdio: "inherit", shell: true, env: process.env });
		child.once("error", (error) => {
			console.error(`\n[pi-supervised] cannot start pi via ${LAUNCHER}: ${error.message}`);
			resolve(-1);
		});
		child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : -1)));
	});
}

/** The decision, separated from the process so it can be tested. Mutates `history` (restart timestamps). */
function decide(code, crashBefore, crashAfter, history, now) {
	while (history.length && now - history[0] > WINDOW_MS) history.shift();
	if (code === 0) return "stop";
	if (crashAfter <= crashBefore) return "stop"; // not a crash record: config error, missing node, user abort
	if (history.length >= MAX_RESTARTS) return "stop";
	history.push(now);
	return "restart";
}

async function supervise(argv) {
	const history = [];
	for (;;) {
		process.env.PI_SUPERVISED = "1";
		// Startup diagnostics for the resilience extension, in a separate process so nothing is loaded twice in pi.
		try {
			spawn(process.execPath, [join(AGENT_DIR, "bin", "pi-loadcheck.mjs"), process.cwd()], { stdio: "ignore", detached: true, env: process.env }).unref();
		} catch {
			/* diagnostics are optional */
		}
		const before = crashMtime();
		const code = await runPi(argv);
		const decision = decide(code, before, crashMtime(), history, Date.now());
		log(`exit ${code} argv=${JSON.stringify(argv)} -> ${decision} (restarts in window: ${history.length})`);
		if (decision === "stop") {
			if (code !== 0) console.error(`\n[pi-supervised] pi exited with code ${code}; not restarting (${history.length >= MAX_RESTARTS && crashMtime() > before ? "restart budget used up" : "no fresh crash record"}). Resume later with: pi --continue`);
			process.exit(code);
		}
		argv = resumeArgs();
		log(`restart argv=${JSON.stringify(argv)}`);
		console.error(`\n[pi-supervised] pi crashed (exit ${code}). Restart ${history.length}/${MAX_RESTARTS} with \`pi ${argv[0]} ${argv[1] ?? ""}\` in ${PAUSE_S} s — Ctrl+C to stop.`);
		await new Promise((resolve) => setTimeout(resolve, PAUSE_S * 1000));
	}
}

function selftest() {
	let ok = 0;
	let fail = 0;
	const check = (name, got, want) => {
		if (got === want) ok++;
		else fail++;
		console.log(`${got === want ? "ok  " : "FAIL"} ${name}: ${got}`);
	};
	check("clean exit stops", decide(0, 1, 1, [], 1000), "stop");
	check("exit 1 without a crash record stops", decide(1, 1, 1, [], 1000), "stop");
	check("exit 1 with a fresh crash record restarts", decide(1, 1, 2, [], 1000), "restart");
	const history = [];
	for (let i = 0; i < 3; i++) decide(1, i, i + 1, history, 1000 + i);
	check("budget of 3 exhausted", decide(1, 10, 11, history, 2000), "stop");
	check("budget resets after the window", decide(1, 10, 11, history, 1000 + WINDOW_MS + 1), "restart");
	check("quote keeps spaces", quote("a b"), '"a b"');
	check("quote plain", quote("--continue"), "--continue");
	const dir = mkdtempSync(join(tmpdir(), "pi-supervised-"));
	const file = join(dir, "crashes.json");
	writeFileSync(file, JSON.stringify([{ timestamp: "t", sessionFile: "C:/x/s.jsonl" }]));
	check("resume uses the crashed session file", JSON.stringify(resumeArgs(file)), JSON.stringify(["--session", "C:/x/s.jsonl"]));
	writeFileSync(file, JSON.stringify([{ timestamp: "t" }]));
	check("resume falls back to --continue", JSON.stringify(resumeArgs(file)), JSON.stringify(["--continue"]));
	rmSync(dir, { recursive: true, force: true });
	console.log(fail ? `selftest FAILED (${fail})` : `selftest ok (${ok})`);
	process.exit(fail ? 1 : 0);
}

if (process.argv.includes("--selftest")) selftest();
else {
	// Ctrl+C belongs to pi while it runs: the supervisor must outlive it to see the exit code.
	process.on("SIGINT", () => {});
	process.on("SIGBREAK", () => {});
	supervise(process.argv.slice(2)).catch((error) => {
		console.error(`[pi-supervised] ${error?.message ?? error}`);
		process.exit(1);
	});
}
