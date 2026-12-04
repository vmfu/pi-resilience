/**
 * pi-resilience — crash recovery and error feedback for pi coding-agent sessions.
 *
 * prevent: an unhandled rejection that originates in a local extension (<agent-dir>/extensions/…) never takes pi
 *          down. Anything else keeps Node's default behaviour, which is pi's own crash handling.
 * recover: bin/pi-supervised.mjs reopens the crashed session with `pi --session <file>` after a crash; this
 *          extension only recognises that.
 * learn:   everything that goes wrong is fed to the agent as a message that starts a turn with the instruction to
 *          fix it: crash records (crashes.json), suppressed rejections, the error log since the last feed, the
 *          startup "Extension issues" written by bin/pi-loadcheck.mjs, and a turn that died from a provider error,
 *          which is resumed in time (429 usage limit at the named reset time, transient errors with backoff).
 *          Feeds are deduplicated and rate limited: at most one triggered turn per FLOOD_MS, the rest is delivered
 *          at the end of the current turn.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface CrashRecord {
	timestamp?: string;
	version?: string;
	kind?: string;
	message?: string;
	stack?: string;
	sessionFile?: string;
	cwd?: string;
	notified?: boolean;
}

interface PendingResume {
	at: number;
	kind: "limit" | "transient";
	reason: string;
	attempts: number;
	signature: string;
}

interface State {
	lastCrashFed: string | null;
	suppressed: number;
	errorLogLinesFed: number;
	pendingResume?: PendingResume | null;
}

interface LoadIssues {
	ts?: string;
	cwd?: string;
	errors?: Array<{ path?: string; error?: string } | string>;
	warnings?: Array<{ path?: string; warning?: string } | string>;
}

interface Feed {
	source: string;
	title: string;
	body: string;
	/** Errors may start a turn at once; warnings are only delivered into the context. */
	errors: boolean;
}

const FLOOD_MS = 2 * 60 * 1000;
const DEDUPE_MS = 10 * 60 * 1000;
const PROCESS_STARTED_AT = Date.now();

const norm = (p: string) => p.split(String.fromCharCode(92)).join("/").replace(/\/+$/, "").toLowerCase();
const agentDir = () => process.env.PI_CODING_AGENT_DIR ?? join(process.env.USERPROFILE ?? process.env.HOME ?? "", ".pi", "agent");
const crashFile = () => join(agentDir(), "crashes.json");
const stateFile = () => join(agentDir(), "resilience.json");
const errorLog = () => join(agentDir(), "extension-errors.log");
const loadIssuesFile = () => join(agentDir(), "load-issues.json");
const extensionsRoot = () => norm(join(agentDir(), "extensions")) + "/";

function readJson<T>(file: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(file, "utf-8")) as T;
	} catch {
		return fallback;
	}
}

function readState(): State {
	return { lastCrashFed: null, suppressed: 0, errorLogLinesFed: 0, ...readJson<Partial<State>>(stateFile(), {}) };
}

function writeState(state: State): void {
	try {
		writeFileSync(stateFile(), JSON.stringify(state, null, 1), "utf-8");
	} catch {
		/* best effort */
	}
}

function fromExtension(stack: string): boolean {
	return norm(stack).includes(extensionsRoot());
}

type Level = "info" | "warning" | "error";
/** A ctx goes stale after /reload or a session switch; a late continuation must not take pi down for a message. */
function notify(ctx: ExtensionContext | null | undefined, text: string, level: Level = "info"): void {
	try {
		ctx?.ui.notify(text, level);
	} catch {
		/* stale ctx */
	}
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);

export default function (pi: ExtensionAPI): void {
	let currentCtx: ExtensionContext | null = null;
	let state = readState();
	let lastTriggerAt = 0;
	const recent = new Map<string, number>();

	/** One door for everything that goes wrong: deduplicated, rate limited, always ends in the agent's context. */
	const feed = (item: Feed): void => {
		const now = Date.now();
		const seen = recent.get(item.title);
		recent.set(item.title, now);
		if (seen !== undefined && now - seen < DEDUPE_MS) return;
		const trigger = item.errors && now - lastTriggerAt > FLOOD_MS;
		if (trigger) lastTriggerAt = now;
		const task = `Task: find the root cause. If the source is an extension under ${extensionsRoot()}, fix it (edit, type-check, commit) and report briefly. If it is pi core or something external, explain and propose a workaround. Never just acknowledge.`;
		try {
			pi.sendMessage({ customType: "extension-error", content: `**${item.title}**\n\n${item.body}\n\n${task}`, display: true, details: { source: item.source, errors: item.errors } }, { deliverAs: "followUp", triggerTurn: trigger });
		} catch {
			/* stale pi object after reload */
			return;
		}
		notify(currentCtx, `${item.title}${trigger ? "" : " — delivered into the context without starting a turn"}`, item.errors ? "warning" : "info");
	};

	pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
		currentCtx = ctx;
		// 1. The previous run crashed and the supervisor (or the user) reopened the session.
		const records = readJson<CrashRecord[]>(crashFile(), []).filter((r) => typeof r.timestamp === "string" && typeof r.message === "string");
		const fresh = records.filter((r) => (!state.lastCrashFed || (r.timestamp ?? "") > state.lastCrashFed) && (!r.cwd || norm(r.cwd) === norm(ctx.cwd)));
		if (fresh.length) {
			const latest = fresh[fresh.length - 1];
			state = { ...state, lastCrashFed: latest.timestamp ?? null };
			writeState(state);
			const supervised = process.env.PI_SUPERVISED === "1" ? "pi was restarted by the supervisor (pi --session with the crashed session file)" : "pi was started by hand";
			feed({ source: "crash", title: `Previous run crashed — ${latest.kind ?? "unknown"} · ${latest.timestamp}`, errors: true, body: `${supervised}.\nSession: ${latest.sessionFile ?? "?"}\nMessage: ${latest.message}\nStack (first 1500 chars):\n${(latest.stack ?? "").slice(0, 1500)}` });
		}
		// 2. A resume scheduled before a restart is still due: carry it over (or drop it when it is long past).
		if (state.pendingResume && state.pendingResume.at > Date.now() - 12 * 60 * 60 * 1000) scheduleResume({ ...state.pendingResume, at: Math.max(state.pendingResume.at, Date.now() + 30_000) });
		else if (state.pendingResume) persistResume(null);
		// 3. Suppressed errors that were never fed (another cwd, or a feed that could not be delivered).
		if (existsSync(errorLog())) {
			const lines = readFileSync(errorLog(), "utf-8").split("\n");
			if (lines.length > state.errorLogLinesFed) {
				const unfed = lines.slice(Math.max(0, state.errorLogLinesFed - 1)).join("\n");
				state = { ...state, errorLogLinesFed: lines.length };
				writeState(state);
				if (unfed.trim()) feed({ source: "error-log", title: `Suppressed extension errors since last time — ${unfed.split("suppressed unhandled rejection").length - 1}`, errors: true, body: unfed.slice(-3000) });
			}
		}
		// 4. Startup "Extension issues": pi-loadcheck.mjs runs in a separate process before pi starts; wait briefly for it.
		for (let waited = 0; waited < 15000; waited += 1000) {
			const issues = readJson<LoadIssues | null>(loadIssuesFile(), null);
			const ts = issues?.ts ? Date.parse(issues.ts) : 0;
			if (issues && ts >= PROCESS_STARTED_AT - 60000) {
				const errors = (issues.errors ?? []).map((e) => (typeof e === "string" ? e : `${e.path ?? "?"}: ${e.error ?? ""}`));
				const warnings = (issues.warnings ?? []).map((w) => (typeof w === "string" ? w : `${w.path ?? "?"}: ${w.warning ?? ""}`));
				if (errors.length || warnings.length) {
					feed({ source: "load", title: `Extension load issues: ${errors.length} errors, ${warnings.length} warnings`, errors: errors.length > 0, body: [...errors.map((e) => `ERROR: ${e}`), ...warnings.map((w) => `Warning: ${w}`)].join("\n").slice(0, 3000) });
				}
				break;
			}
			await sleep(1000);
		}
	});

	process.on("unhandledRejection", (reason: unknown) => {
		const stack = reason instanceof Error ? (reason.stack ?? `${reason.name}: ${reason.message}`) : String(reason);
		if (!fromExtension(stack)) {
			// Not ours: keep pi's default handling (the throw becomes an uncaught exception).
			setTimeout(() => {
				throw reason;
			}, 0);
			return;
		}
		state = { ...state, suppressed: state.suppressed + 1, errorLogLinesFed: state.errorLogLinesFed + 1 };
		writeState(state);
		try {
			appendFileSync(errorLog(), `${new Date().toISOString()} suppressed unhandled rejection\n${stack}\n\n`, "utf-8");
		} catch {
			/* best effort */
		}
		feed({ source: "unhandledRejection", title: `Extension error suppressed: ${stack.split("\n")[0].slice(0, 120)}`, errors: true, body: stack.slice(0, 2500) });
	});

	// ---- Resurrect: a turn that died from a provider error is resumed in time, not only reported ----------------------------
	let resumeTimer: ReturnType<typeof setTimeout> | null = null;
	let lastRunError: { message: string; at: number } | null = null;

	function persistResume(pending: PendingResume | null): void {
		state = { ...state, pendingResume: pending };
		writeState(state);
	}
	function clearResumeTimer(): void {
		if (resumeTimer) clearTimeout(resumeTimer);
		resumeTimer = null;
	}

	/** A 429 with a reset time is the long case; timeouts and 5xx are the short case; everything else is not retried. */
	function classify(message: string): { kind: "limit" | "transient" | "none"; firstAt: number } {
		const lower = message.toLowerCase();
		if (lower.includes("429") || lower.includes("usage limit") || lower.includes("rate limit")) {
			const marker = "reset at ";
			const start = message.indexOf(marker);
			const parts = start >= 0 ? message.slice(start + marker.length, start + marker.length + 19).split(/[- :]/).map(Number) : [];
			// Z.ai prints the reset time in UTC+8; a wrong zone only costs extra 20-minute waits.
			const parsed = parts.length >= 6 && parts.every(Number.isFinite) ? Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3] - 8, parts[4], parts[5]) : NaN;
			return { kind: "limit", firstAt: Number.isFinite(parsed) ? Math.max(parsed, Date.now()) + 60_000 : Date.now() + 10 * 60_000 };
		}
		const transient = ["timeout", "timed out", "econnreset", "econnrefused", "etimedout", "fetch failed", "network", "socket hang up", "502", "503", "504", "overloaded"];
		return transient.some((t) => lower.includes(t)) ? { kind: "transient", firstAt: Date.now() + 60_000 } : { kind: "none", firstAt: 0 };
	}

	function scheduleResume(pending: PendingResume): void {
		clearResumeTimer();
		persistResume(pending);
		const wait = Math.max(1000, pending.at - Date.now());
		resumeTimer = setTimeout(() => {
			resumeTimer = null;
			const what = pending.kind === "limit" ? "usage limit (429)" : "transient provider error";
			notify(currentCtx, `resilience: retrying the turn — ${what}; attempt ${pending.attempts}`, "info");
			try {
				pi.sendMessage({ customType: "resume", content: `**Continue** — the previous turn died (${what}: ${pending.reason.slice(0, 300)}). Finish the unfinished steps from where you stopped; re-read the last session entries if needed.`, display: true, details: { kind: pending.kind, attempts: pending.attempts } }, { triggerTurn: true, deliverAs: "steer" });
			} catch {
				/* stale pi object */
			}
		}, wait);
		notify(currentCtx, `resilience: the turn died (${pending.kind}); continuation scheduled for ${clock(pending.at)} (attempt ${pending.attempts})`, "warning");
	}

	pi.on("agent_end", (event: { messages?: Array<{ role?: string; stopReason?: string; errorMessage?: string }> }) => {
		const last = [...(event.messages ?? [])].reverse().find((m) => m.role === "assistant");
		lastRunError = last?.stopReason === "error" && last.errorMessage ? { message: last.errorMessage, at: Date.now() } : null;
	});

	pi.on("agent_settled", (event: { aborted?: boolean }) => {
		if (event.aborted || !lastRunError) {
			// A clean settle, or a user abort, ends any resurrection cycle the user has taken over.
			if (!lastRunError && state.pendingResume) {
				clearResumeTimer();
				persistResume(null);
			}
			lastRunError = null;
			return;
		}
		const error = lastRunError;
		lastRunError = null;
		const { kind, firstAt } = classify(error.message);
		if (kind === "none") {
			feed({ source: "provider", title: `The turn died with an error that is not auto-resumed: ${error.message.slice(0, 120)}`, errors: false, body: error.message.slice(0, 1500) });
			return;
		}
		const signature = `${kind}|${error.message.slice(0, 160)}`;
		const previous = state.pendingResume?.signature === signature ? state.pendingResume : null;
		const attempts = (previous?.attempts ?? 0) + 1;
		const cap = kind === "limit" ? 12 : 4;
		if (attempts > cap) {
			feed({ source: "provider", title: `Auto-resume exhausted (${attempts - 1} attempts): ${error.message.slice(0, 120)}`, errors: true, body: error.message.slice(0, 1500) });
			persistResume(null);
			return;
		}
		const stepMs = kind === "limit" ? 20 * 60_000 : [60_000, 180_000, 480_000, 900_000][Math.min(attempts - 1, 3)];
		const at = previous ? Math.max(previous.at + stepMs, Date.now() + 30_000) : firstAt;
		scheduleResume({ at, kind, reason: error.message, attempts, signature });
	});

	const report = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
		if (args.trim() === "resume cancel") {
			clearResumeTimer();
			persistResume(null);
			notify(ctx, "resilience: scheduled continuation cancelled");
			return;
		}
		if (args.trim() === "resume") {
			const p = state.pendingResume;
			notify(ctx, p ? `resilience: continuation scheduled for ${clock(p.at)} (${p.kind}, attempt ${p.attempts}); /resilience resume cancel to cancel` : "resilience: nothing scheduled");
			return;
		}
		if (args.trim() === "crash-test") {
			notify(ctx, "Crash test: pi will crash in 3 seconds. The supervisor should reopen the crashed session (pi --session), and the next turn should start with the crash report.", "warning");
			setTimeout(() => {
				throw new Error("resilience crash test (deliberate)");
			}, 3000);
			return;
		}
		const records = readJson<CrashRecord[]>(crashFile(), []).reverse().slice(0, 5);
		const lines = [`resilience: lastCrashFed=${state.lastCrashFed ?? "-"} · suppressed=${state.suppressed} · supervisor=${process.env.PI_SUPERVISED === "1" ? "on" : "off"}`];
		if (!records.length) lines.push("crashes.json: no records");
		for (const r of records) lines.push(`${r.timestamp} ${r.kind ?? "?"} notified=${r.notified ?? "-"} [${r.cwd ?? "?"}] ${String(r.message ?? "").slice(0, 140)}`);
		notify(ctx, lines.join("\n"));
	};
	pi.registerCommand("crashes", { description: "Crash records pi kept (last 5) and the resilience state", handler: report });
	pi.registerCommand("resilience", { description: "Resilience state and feeds. `crash-test` crashes pi on purpose in 3 s; `resume` shows the scheduled continuation, `resume cancel` cancels it", handler: report });
}
