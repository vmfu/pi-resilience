/**
 * resilience — prevent, recover, learn.
 *
 * prevent: an unhandled rejection that originates in a local extension (<agent-dir>/extensions/…) never takes pi
 *          down. Anything else keeps Node's default behaviour, which is pi's own crash handling.
 * recover: pi-supervised.mjs behind the `pi` wrapper resumes the session with `pi -r` after a crash.
 * learn:   everything that goes wrong without a crash is fed to the agent as a message, so a turn starts with the
 *          error and the instruction to fix it: crash records (crashes.json), suppressed rejections, the error log
 *          since the last feed, and the startup "Extension issues" that pi-loadcheck.mjs wrote to load-issues.json
 *          before pi started. Feeding is deduplicated and rate limited: at most one triggered turn per FLOOD_MS,
 *          the rest is delivered at the end of the current turn.
 */
import { appendFileSync, existsSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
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

interface Guard {
	at: number;
	kind: "limit" | "transient";
	reason: string;
	/** The goal-state the guard was set for: it only wakes a goal that has not moved since. */
updatedAt: number;
	status: string;
	/** How many times the goal was woken already; the guard re-arms at the steady period until the goal moves. */
	wakes?: number;
}

interface State {
	lastCrashFed: string | null;
	suppressed: number;
	errorLogLinesFed: number;
	pendingResume?: PendingResume | null;
	/** Guard over a goal that pi-goal did not resume in time (quota untangling). */
	pendingGuard?: Guard | null;
	/** Self-service reload (the `reload` tool); undefined means enabled. */
	reloadEnabled?: boolean;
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
const remindersFile = () => join(agentDir(), "reminders.json");

interface Reminder {
	/** ISO date, YYYY-MM-DD; shown once at the first session start on or after it. */
	at: string;
	text: string;
	delivered?: string;
}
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

/** pi-goal persists its goal as `goal-state` custom entries; the last one on the branch is the current state. */
export function lastGoalState(entries: ReadonlyArray<Record<string, unknown>>): { status: string; updatedAt: number } | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry && entry.type === "custom" && entry.customType === "goal-state") {
			const goal = (entry.data as { goal?: { status?: string; updatedAt?: number } } | undefined)?.goal;
			return goal && typeof goal.status === "string" ? { status: goal.status, updatedAt: goal.updatedAt ?? 0 } : null;
		}
	}
	return null;
}

/** While a goal owns the loop (any state but complete), pi-goal resumes its own work and keeps its accounting; resilience only stands guard past a deadline. */
export function decideResume(goal: { status: string } | null): "yield" | "own" {
	return goal && goal.status !== "complete" ? "yield" : "own";
}
/** How long past the earliest sensible resume time resilience waits before it wakes a goal that pi-goal did not resume; overridable for tests. */
const GUARD_MARGIN_MS = Number(process.env.PI_RESILIENCE_GUARD_MARGIN_MS) || 30 * 60_000;
/** The steady retry period once the backoff ladder is over: retries never stop, the connection may come back at any time; overridable for tests. */
export const RETRY_MS = Number(process.env.PI_RESILIENCE_RETRY_MS) || 15 * 60_000;
/** The ladder as fractions of the steady period: 1, 3, 8 and 15 minutes by default; a short test period scales it down. */
export const LADDER: number[] = [1 / 15, 3 / 15, 8 / 15, 1].map((k) => Math.max(RETRY_MS < 1000 ? 50 : 1000, Math.round(k * RETRY_MS)));
/** A usage limit is retried at this step (20 minutes by default) or at the reset time the provider names. */
export const LIMIT_STEP_MS = Math.max(RETRY_MS < 1000 ? 50 : 1000, Math.round(RETRY_MS * 4 / 3));
const fmtPeriod = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} мин` : ms < 1000 ? `${ms} мс` : `${Math.round(ms / 1000)} с`);
/** A command queued for the moment the agent settles: the file is sent as the user's message once and removed. */
const queuedCommandFile = (): string => join(agentDir(), "queued-command.txt");
const logLine = (text: string): void => {
	try {
		appendFileSync(join(agentDir(), "resilience.log"), `${new Date().toISOString()} ${text}\n`, "utf-8");
	} catch {
		/* best effort */
	}
};

export default function (pi: ExtensionAPI): void {
	let currentCtx: ExtensionContext | null = null;
	let state = readState();
	let lastTriggerAt = 0;
	let reloadRequested = false;
	const recent = new Map<string, number>();

	/** One door for everything that goes wrong: deduplicated, rate limited, always ends in the agent's context. */
	const feed = (item: Feed): void => {
		const now = Date.now();
		const seen = recent.get(item.title);
		recent.set(item.title, now);
		if (seen !== undefined && now - seen < DEDUPE_MS) return;
		const trigger = item.errors && now - lastTriggerAt > FLOOD_MS;
		if (trigger) lastTriggerAt = now;
		const task = `Задача: найди первопричину. Если источник — расширение в ${extensionsRoot()}, почини его (правка, проверка типов, коммит) и доложи коротко. Если это ядро pi или внешнее — объясни и предложи обход. Не отделывайся подтверждением.`;
		try {
			pi.sendMessage({ customType: "extension-error", content: `**${item.title}**\n\n${item.body}\n\n${task}`, display: true, details: { source: item.source, errors: item.errors } }, { deliverAs: "followUp", triggerTurn: trigger });
		} catch {
			/* stale pi object after reload */
			return;
		}
		notify(currentCtx, `${item.title}${trigger ? "" : " — доложу в контекст без запуска хода"}`, item.errors ? "warning" : "info");
	};

	pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
		currentCtx = ctx;
		// Reminders (`/resilience remind <YYYY-MM-DD> <text>`): due ones are shown once, without starting a turn.
		try {
			const reminders = readJson<Reminder[]>(remindersFile(), []);
			const today = new Date().toISOString().slice(0, 10);
			let changed = false;
			for (const reminder of reminders) {
				if (typeof reminder.at !== "string" || reminder.at > today || reminder.delivered) continue;
				reminder.delivered = new Date().toISOString();
				changed = true;
				try {
					pi.sendMessage({ customType: "reminder", content: `**Напоминание (${reminder.at})**: ${reminder.text}`, display: true, details: { at: reminder.at } }, { triggerTurn: false, deliverAs: "nextTurn" });
				} catch {
					/* stale pi object */
				}
				notify(ctx, `Напоминание (${reminder.at}): ${reminder.text.slice(0, 160)}`, "warning");
			}
			if (changed) writeFileSync(remindersFile(), JSON.stringify(reminders, null, 1), "utf-8");
		} catch {
			/* best effort */
		}
		// 1. The previous run crashed and the supervisor (or the user) resumed the session.
		const records = readJson<CrashRecord[]>(crashFile(), []).filter((r) => typeof r.timestamp === "string" && typeof r.message === "string");
		const fresh = records.filter((r) => (!state.lastCrashFed || (r.timestamp ?? "") > state.lastCrashFed) && (!r.cwd || norm(r.cwd) === norm(ctx.cwd)));
		if (fresh.length) {
			const latest = fresh[fresh.length - 1];
			state = { ...state, lastCrashFed: latest.timestamp ?? null };
			writeState(state);
			const supervised = process.env.PI_SUPERVISED === "1" ? "pi перезапущен надзирателем: pi --session с файлом крашнувшейся сессии" : "pi запущен вручную";
			feed({ source: "crash", title: `Сбой предыдущего запуска — ${latest.kind ?? "unknown"} · ${latest.timestamp}`, errors: true, body: `${supervised}.\nСессия: ${latest.sessionFile ?? "?"}\nСообщение: ${latest.message}\nСтек (первые 1500 знаков):\n${(latest.stack ?? "").slice(0, 1500)}` });
		}
		// 2. Suppressed errors that were never fed (another cwd, or a feed that could not be delivered).
		if (existsSync(errorLog())) {
			const text = readFileSync(errorLog(), "utf-8");
			const lines = text.split("\n");
			if (lines.length > state.errorLogLinesFed) {
				const unfed = lines.slice(Math.max(0, state.errorLogLinesFed - 1)).join("\n");
				state = { ...state, errorLogLinesFed: lines.length };
				writeState(state);
				if (unfed.trim()) feed({ source: "error-log", title: `Подавленные ошибки расширений с прошлого раза — ${(unfed.match(/suppressed unhandled rejection/g) ?? []).length}`, errors: true, body: unfed.slice(-3000) });
			}
		}
		// A resume scheduled before a restart is still due: carry it over (or drop it when it is long past).
		if (state.pendingResume && state.pendingResume.at > Date.now() - 12 * 60 * 60 * 1000) scheduleResume({ ...state.pendingResume, at: Math.max(state.pendingResume.at, Date.now() + 30_000) });
		else if (state.pendingResume) persistResume(null);
		if (state.pendingGuard && state.pendingGuard.at > Date.now() - 12 * 60 * 60 * 1000) scheduleGuard({ ...state.pendingGuard, at: Math.max(state.pendingGuard.at, Date.now() + 30_000) });
		else if (state.pendingGuard) persistGuard(null);
		// 3. Startup "Extension issues": pi-loadcheck.mjs runs in a separate process before pi starts; wait briefly for it.
		for (let waited = 0; waited < 15000; waited += 1000) {
			const issues = readJson<LoadIssues | null>(loadIssuesFile(), null);
			const ts = issues?.ts ? Date.parse(issues.ts) : 0;
			if (issues && ts >= PROCESS_STARTED_AT - 60000) {
				const errors = (issues.errors ?? []).map((e) => (typeof e === "string" ? e : `${e.path ?? "?"}: ${e.error ?? ""}`));
				const warnings = (issues.warnings ?? []).map((w) => (typeof w === "string" ? w : `${w.path ?? "?"}: ${w.warning ?? ""}`));
				if (errors.length || warnings.length) {
					feed({ source: "load", title: `Ошибки загрузки расширений: ${errors.length}, предупреждения: ${warnings.length}`, errors: errors.length > 0, body: [...errors.map((e) => `ОШИБКА: ${e}`), ...warnings.map((w) => `Предупреждение: ${w}`)].join("\n").slice(0, 3000) });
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
		feed({ source: "unhandledRejection", title: `Ошибка расширения подавлена: ${stack.split("\n")[0].slice(0, 120)}`, errors: true, body: stack.slice(0, 2500) });
	});

	// ---- Resurrect: a turn that died from a provider error is resumed in time, not only reported ----------------------------
	let resumeTimer: ReturnType<typeof setTimeout> | null = null;
	let lastRunError: { message: string; at: number } | null = null;

	const persistResume = (pending: PendingResume | null): void => {
		state = { ...state, pendingResume: pending };
		writeState(state);
	};
	const clearResumeTimer = (): void => {
		if (resumeTimer) clearTimeout(resumeTimer);
		resumeTimer = null;
	};
	// While a goal owns the loop, pi-goal does the recovering; resilience stands guard past a deadline and wakes a goal that stayed stuck.
	let guardTimer: ReturnType<typeof setTimeout> | null = null;
	const clearGuardTimer = (): void => {
		if (guardTimer) clearTimeout(guardTimer);
		guardTimer = null;
	};
	const persistGuard = (guard: Guard | null): void => {
		state = { ...state, pendingGuard: guard };
		writeState(state);
	};
	const scheduleGuard = (guard: Guard): void => {
		clearGuardTimer();
		persistGuard(guard);
		const wait = Math.min(Math.max(1000, guard.at - Date.now()), 2 ** 31 - 1); // a far-future provider hint must not overflow the 32-bit timer
		guardTimer = setTimeout(() => {
			guardTimer = null;
			const entries = currentCtx ? (currentCtx.sessionManager.getBranch() as unknown as ReadonlyArray<Record<string, unknown>>) : [];
			const current = lastGoalState(entries);
			if (!current || current.updatedAt !== guard.updatedAt || current.status === "complete") {
				logLine(`goal guard: the goal moved on (${current?.status ?? "none"}), nothing to do`);
				persistGuard(null);
				return;
			}
			logLine(`goal guard: the goal is still ${current.status} past the deadline (${guard.kind}: ${guard.reason.slice(0, 160)}), waking it with /goal resume`);
			notify(currentCtx, `resilience: цель всё ещё ${current.status} после сбоя (${guard.kind}) — будлю через /goal resume`, "warning");
			try {
				pi.sendUserMessage("/goal resume", { expandPromptTemplates: true });
			} catch {
				/* stale pi object */
			}
			// A wake that works moves the goal (pi-goal rewrites its state) and the next check ends the guard; a goal that stays put is woken again at the steady period.
			scheduleGuard({ ...guard, at: Date.now() + RETRY_MS, wakes: (guard.wakes ?? 0) + 1 });
		}, wait);
		notify(currentCtx, `resilience: ход оборвался (${guard.kind}); цель ${guard.status} — восстановление ведёт pi-goal, страховка на ${new Date(guard.at).toTimeString().slice(0, 5)}, далее каждые ${fmtPeriod(RETRY_MS)} пока цель не сдвинется`, "warning");
	};

	/** A 429 with a reset time is the long case; timeouts, 5xx and name-resolution failures are the short case;
	 *  auth and bad-request errors are not retried. DNS counts as transient: 05.12 06:30 the provider answered
	 *  `Connection error.: getaddrinfo ENOTFOUND api.z.ai` after Windows DNS-Client 1014 (every configured server
	 *  silent for ~30 s); the old marker list had no DNS words, so the turn died without a resume. */
	const FATAL_MARKERS = ["invalid api key", "unauthorized", "authentication error", "bad request"];
	const TRANSIENT_MARKERS = [
		"timeout", "timed out", "econnreset", "econnrefused", "etimedout", "fetch failed", "network", "socket hang up",
		"502", "503", "504", "overloaded",
		// name resolution and generic transport failures: Node DNS errors reach us as text, not as codes
		"enotfound", "getaddrinfo", "eai_again", "eai_noname", "dns", "connection error",
		"econnaborted", "ehostunreach", "enetunreach", "ehostdown", "enetdown", "epipe",
	];
	const classify = (message: string): { kind: "limit" | "transient" | "none"; firstAt: number } => {
		const lower = message.toLowerCase();
		if (lower.includes("429") || lower.includes("usage limit") || lower.includes("rate limit")) {
			const marker = "reset at ";
			const start = message.indexOf(marker);
			const parts = start >= 0 ? message.slice(start + marker.length, start + marker.length + 19).split(/[- :]/).map(Number) : [];
			// The provider prints the reset time in its own zone (UTC+8); a wrong guess only costs an extra 20-minute wait.
			const parsed = parts.length >= 6 && parts.every(Number.isFinite) ? Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3] - 8, parts[4], parts[5]) : NaN;
			return { kind: "limit", firstAt: Number.isFinite(parsed) ? Math.max(parsed, Date.now()) + Math.min(60_000, RETRY_MS) : Date.now() + Math.round(LIMIT_STEP_MS / 2) };
		}
		if (FATAL_MARKERS.some((t) => lower.includes(t))) return { kind: "none", firstAt: 0 };
		return TRANSIENT_MARKERS.some((t) => lower.includes(t)) ? { kind: "transient", firstAt: Date.now() + LADDER[0] } : { kind: "none", firstAt: 0 };
	};

	const scheduleResume = (pending: PendingResume): void => {
		clearResumeTimer();
		persistResume(pending);
		const wait = Math.min(Math.max(1000, pending.at - Date.now()), 2 ** 31 - 1); // a far-future provider hint must not overflow the 32-bit timer
		resumeTimer = setTimeout(() => {
			resumeTimer = null;
			const what = pending.kind === "limit" ? "лимит использования тарифа (429)" : "временная ошибка провайдера";
			notify(currentCtx, `resilience: повтор хода — ${what}; попытка ${pending.attempts}`, "info");
			try {
				pi.sendMessage({ customType: "resume", content: `**Продолжай** — предыдущий ход оборвался (${what}: ${pending.reason.slice(0, 300)}). Закончи незавершённые шаги с того места, где остановился; если нужно, перечитай последние записи сессии.`, display: true, details: { kind: pending.kind, attempts: pending.attempts } }, { triggerTurn: true, deliverAs: "steer" });
			} catch {
				/* stale pi object */
			}
		}, wait);
		notify(currentCtx, `resilience: ход оборвался (${pending.kind}); продолжение назначено на ${new Date(pending.at).toTimeString().slice(0, 5)} (попытка ${pending.attempts})`, "warning");
	};

	pi.on("agent_end", (event: { messages?: Array<{ role?: string; stopReason?: string; errorMessage?: string }> }) => {
		const last = [...(event.messages ?? [])].reverse().find((m) => m.role === "assistant");
		lastRunError = last?.stopReason === "error" && last.errorMessage ? { message: last.errorMessage, at: Date.now() } : null;
	});

	pi.on("agent_settled", (event: { aborted?: boolean }, ctx: ExtensionContext) => {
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
			feed({ source: "provider", title: `Ход оборвался ошибкой без авто-продолжения: ${error.message.slice(0, 120)}`, errors: false, body: error.message.slice(0, 1500) });
			return;
		}
		const goal = lastGoalState(ctx.sessionManager.getBranch() as unknown as ReadonlyArray<Record<string, unknown>>);
		if (decideResume(goal) === "yield") {
			// pi-goal owns the loop: its recovery or continuation handles the error; resilience only stands guard past a deadline.
			if (state.pendingResume) {
				clearResumeTimer();
				persistResume(null);
			}
			scheduleGuard({ at: Math.max(firstAt, Date.now()) + GUARD_MARGIN_MS, kind, reason: error.message, updatedAt: goal?.updatedAt ?? 0, status: goal?.status ?? "unknown" });
			return;
		}
		const signature = `${kind}|${error.message.slice(0, 160)}`;
		const previous = state.pendingResume?.signature === signature ? state.pendingResume : null;
		const attempts = (previous?.attempts ?? 0) + 1;
		if (attempts === LADDER.length + 1) {
			// The ladder is over: the same period repeats until the connection returns. Nothing is given up.
			const period = kind === "limit" ? LIMIT_STEP_MS : RETRY_MS;
			logLine(`resume: ladder over after ${attempts - 1} attempts (${kind}); continuing every ${period} ms`);
			notify(currentCtx, `resilience: лестница попыток пройдена (${attempts - 1}); продолжаю каждые ${fmtPeriod(period)} до восстановления соединения`, "info");
		}
		const stepMs = kind === "limit" ? LIMIT_STEP_MS : LADDER[Math.min(attempts - 1, LADDER.length - 1)] ?? RETRY_MS;
		const at = previous ? Math.max(previous.at + stepMs, Date.now() + Math.min(30_000, stepMs)) : firstAt;
		scheduleResume({ at, kind, reason: error.message, attempts, signature });
	});

	// ---- Self-service reload: the agent presses the button itself --------------------------------------------
	// pi cannot reload while the agent runs, and tools do not get a command ctx: the tool records the request and ends
	// the run; after the agent settles the command below runs ctx.reload() (the /reload flow). Switchable.
	pi.registerCommand("resilience-reload", {
		description: "Reload extensions, skills, prompts, themes and context files (the /reload flow)",
		handler: async (_args, ctx) => {
			await ctx.reload();
			return;
		},
	});
	pi.registerTool({
		name: "reload",
		label: "Reload",
		description: "Reload extensions, skills, prompts and context files after this response ends, the same flow as /reload. Use it at the end of a turn that changed extension code on disk, when the live tool schema is older than the code; check the live schema with describeTool first to avoid needless reloads. Switch: /resilience reload on|off.",
		promptSnippet: "Self-service /reload after this turn (extensions, skills, prompts, context files)",
		promptGuidelines: ["Use reload once a turn has shipped an extension change and the live schema lags behind the code on disk; the reload happens after the agent settles, so finish the turn right after calling it."],
		parameters: Type.Object({}),
		async execute() {
			if (state.reloadEnabled === false) return { content: [{ type: "text", text: "reload is switched off; /resilience reload on enables it" }], details: {}, terminate: false };
			reloadRequested = true;
			(globalThis as Record<symbol, boolean>)[Symbol.for("pi.resilience.reloadPending")] = true;
			// The voice extension lets the answer that is being spoken finish instead of stopping playback at the reload.
			(globalThis as Record<symbol, boolean>)[Symbol.for("pi.resilience.reloadPending")] = true;
			return { content: [{ type: "text", text: "Reload requested: pi reloads after this response." }], details: {}, terminate: true };
		},
	});
	pi.on("agent_settled", () => {
		if (!reloadRequested) return;
		reloadRequested = false;
		try {
			pi.sendUserMessage("/resilience-reload", { expandPromptTemplates: true });
		} catch {
			/* stale pi object */
		}
	});
	pi.on("agent_settled", () => {
		// A queued command (the agent's own /goal start, a note left by the operator) goes out after the agent settles, once.
		try {
			const file = queuedCommandFile();
			if (!existsSync(file)) return;
			const content = readFileSync(file, "utf-8").trim();
			if (!content) return;
			pi.sendUserMessage(content, { expandPromptTemplates: true });
			rmSync(file, { force: true });
			logLine(`queued command sent: ${content.slice(0, 120)}`);
		} catch {
			/* stale pi object or unreadable file: the file stays for the next settle */
		}
	});

	const report = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
		if (args.trim() === "reload off") {
			state = { ...state, reloadEnabled: false };
			writeState(state);
			notify(ctx, "resilience: самоперезагрузка ВЫКЛ (/resilience reload on — включить)");
			return;
		}
		if (args.trim() === "reload on") {
			state = { ...state, reloadEnabled: true };
			writeState(state);
			notify(ctx, "resilience: самоперезагрузка ВКЛ");
			return;
		}
		if (args.trim() === "reload now") {
			reloadRequested = true;
			(globalThis as Record<symbol, boolean>)[Symbol.for("pi.resilience.reloadPending")] = true;
			notify(ctx, "resilience: перезагрузка после этого хода");
			return;
		}
		if (args.trim() === "remind" || args.trim().startsWith("remind ")) {
			const rest = args.trim().slice(6).trim();
			if (rest === "list" || rest === "") {
				const reminders = readJson<Reminder[]>(remindersFile(), []);
				notify(ctx, reminders.length ? reminders.map((r) => `${r.at}${r.delivered ? " (delivered " + r.delivered.slice(0, 10) + ")" : ""}: ${r.text}`).join("\n") : "resilience: напоминаний нет; /resilience remind <YYYY-MM-DD> <текст>");
				return;
			}
			const sp = rest.indexOf(" ");
			const at = sp > 0 ? rest.slice(0, sp) : "";
			const text = sp > 0 ? rest.slice(sp + 1).trim() : "";
			const validDate = at.length === 10 && at[4] === "-" && at[7] === "-" && !Number.isNaN(Date.parse(at));
			if (!validDate || !text) {
				notify(ctx, "Usage: /resilience remind <YYYY-MM-DD> <текст>  |  remind list");
				return;
			}
			const reminders = readJson<Reminder[]>(remindersFile(), []);
			reminders.push({ at, text });
			try {
				writeFileSync(remindersFile(), JSON.stringify(reminders, null, 1), "utf-8");
				notify(ctx, `resilience: напоминание на ${at} записано`);
			} catch (error) {
				notify(ctx, `resilience: не записать напоминание (${error instanceof Error ? error.message : String(error)})`, "error");
			}
			return;
		}
		if (args.trim() === "resume cancel") {
			clearResumeTimer();
			persistResume(null);
			clearGuardTimer();
			persistGuard(null);
			notify(ctx, "resilience: авто-продолжение отменено");
			return;
		}
		if (args.trim() === "resume") {
			const p = state.pendingResume;
			const g = state.pendingGuard;
			const status = (p ? `resilience: продолжение назначено на ${new Date(p.at).toTimeString().slice(0, 5)} (${p.kind}, попытка ${p.attempts}); /resilience resume cancel — отменить` : "resilience: ничего не запланировано") + (g ? `; страховка цели на ${new Date(g.at).toTimeString().slice(0, 5)} (${g.kind}${g.wakes ? `, будила ${g.wakes} раз` : ""})` : "") + `; повтор без сдачи: лестница ${LADDER.map(fmtPeriod).join("/")} затем каждые ${fmtPeriod(RETRY_MS)}, лимит — каждые ${fmtPeriod(LIMIT_STEP_MS)}`;
			logLine(`status: ${status}`);
			notify(ctx, status);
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
		const lines = [`resilience: lastCrashFed=${state.lastCrashFed ?? "-"} · suppressed=${state.suppressed} · supervisor=${process.env.PI_SUPERVISED === "1" ? "on" : "off"} · повтор без сдачи: лестница ${LADDER.map(fmtPeriod).join("/")} затем каждые ${fmtPeriod(RETRY_MS)}, лимит — каждые ${fmtPeriod(LIMIT_STEP_MS)}`];
		if (!records.length) lines.push("crashes.json: no records");
		for (const r of records) lines.push(`${r.timestamp} ${r.kind ?? "?"} notified=${r.notified ?? "-"} [${r.cwd ?? "?"}] ${String(r.message ?? "").slice(0, 140)}`);
		logLine(`status: ${lines.join(" | ")}`);
		notify(ctx, lines.join("\n"));
	};
	pi.registerCommand("crashes", { description: "Crash records pi kept (last 5) and the resilience state", handler: report });
	pi.registerCommand("resilience", { description: "Resilience state and feeds. `crash-test` crashes pi on purpose in 3 s to exercise the supervisor and the crash feed", handler: report });
}

// Type-check: npm install && npx tsc -p tsconfig.json (devDependencies pin the types pi 1.7.0 ships); the extension copies fall back to ../tsconfig.json; node_modules sit next to every copy.
