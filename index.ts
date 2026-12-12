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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { createWatchService, fmtUntil, parseUntil, registerBackgroundWork, silentCalls, watchGateDecision, type RunningCall } from "./watch.js";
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
	/** The critic gate on `goal_complete`; undefined means enabled. */
	criticEnabled?: boolean;
	/** The steering gates — `git commit` and `goal_complete`; undefined means enabled. */
	steeringGate?: boolean;
	/** The gate on detached launches without a watch; undefined means enabled. */
	watchGate?: boolean;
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
const NL = String.fromCharCode(10);
const GUARD_MARGIN_MS = Number(process.env.PI_RESILIENCE_GUARD_MARGIN_MS) || 30 * 60_000;
/** The steady retry period once the backoff ladder is over: retries never stop, the connection may come back at any time; overridable for tests. */
export const RETRY_MS = Number(process.env.PI_RESILIENCE_RETRY_MS) || 15 * 60_000;
/** The ladder as fractions of the steady period: 1, 3, 8 and 15 minutes by default; a short test period scales it down. */
export const LADDER: number[] = [1 / 15, 3 / 15, 8 / 15, 1].map((k) => Math.max(RETRY_MS < 1000 ? 50 : 1000, Math.round(k * RETRY_MS)));
/** A usage limit is retried at this step (20 minutes by default) or at the reset time the provider names. */
export const LIMIT_STEP_MS = Math.max(RETRY_MS < 1000 ? 50 : 1000, Math.round(RETRY_MS * 4 / 3));
/** How often the watch poller reads the registry and the watched sources; no model calls. */
export const WATCH_POLL_MS = Number(process.env.PI_WATCH_POLL_MS) || 30_000;
/** A tool call with no update for this many minutes is reported once and never interrupted. */
export const SILENT_MINUTES = Number(process.env.PI_SILENCE_MINUTES) || 60;
const fmtPeriod = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} мин` : ms < 1000 ? `${ms} мс` : `${Math.round(ms / 1000)} с`);
// ---- Critic: one bounded review before a goal closes ---------------------------------------------------------------------------
export interface CriticFinding {
	kind: string;
	text: string;
}
export interface CriticVerdict {
	stamp: string;
	/** The repository HEAD the verdict was given for; the gate names it when the verdict is stale. */
	head?: string | null;
	verdict: "ok" | "not_ok";
	findings: CriticFinding[];
	/** How many critic runs produced the same finding kinds for this stamp: the second one is a question for the operator. */
	runs: number;
	ts: string;
	/** Consecutive not_ok verdicts (reset by an ok); at CRITIC_STREAK_CAP the tool refuses to run again without force. */
	streak?: number;
	/** steering_check results recorded when the critic ran: one per repository it looked at (the plan's and the session's). */
	steering?: Array<{ repo: string; errors: number; warnings: number; unavailable?: boolean }>;
}
const verdictFile = (): string => join(agentDir(), "critic-verdict.json");
/** The previous critic answer in full — its held list is the memory a follow-up starts from. */
const criticTextFile = (): string => join(agentDir(), "critic-last.txt");
const readCriticText = (): string => {
	try {
		return readFileSync(criticTextFile(), "utf-8");
	} catch {
		return "";
	}
};
const readVerdict = (): CriticVerdict | null => {
	try {
		const v = JSON.parse(readFileSync(verdictFile(), "utf-8")) as CriticVerdict;
		return v && typeof v.stamp === "string" && (v.verdict === "ok" || v.verdict === "not_ok") ? v : null;
	} catch {
		return null;
	}
};
const writeVerdict = (v: CriticVerdict | null): void => {
	if (v) writeFileSync(verdictFile(), JSON.stringify(v, null, 1), "utf-8");
	else if (existsSync(verdictFile())) rmSync(verdictFile(), { force: true });
};
/** The goal of this session: the objective text and the plan it names, from the last `/goal` message on the branch. */
export function goalContext(entries: ReadonlyArray<Record<string, unknown>>): { objective: string; planPath: string | null } {
	for (const entry of [...entries].reverse()) {
		const message = (entry as { message?: { role?: string; content?: unknown } }).message;
		if (!message || message.role !== "user") continue;
		const content = message.content;
		const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (b && typeof b === "object" && (b as { text?: unknown }).text ? String((b as { text?: string }).text) : "")).join(" ") : "";
		// pi-goal unfolds /goal into a prompt whose objective sits inside <goal_objective>…</goal_objective>; a typed /goal line is honoured too
		const wrapped = /<goal_objective>([\s\S]*?)<\/goal_objective>/.exec(text);
		const objective = wrapped ? wrapped[1].trim() : text.trim().startsWith("/goal") ? text.trim() : null;
		if (!objective) continue;
		const plan = /([A-Za-z]:[\\/][^\s`"\x27]+?[.]md)/.exec(objective);
		return { objective, planPath: plan ? plan[1] : null };
	}
	return { objective: "", planPath: null };
}
/** What the critic approved: the objective, the plan text and the head of the plan's repository. Any change makes the verdict stale. */
export function criticStamp(objective: string, planText: string | null, head: string | null): string {
	return createHash("sha256").update(objective).update("\0").update(planText ?? "").update("\0").update(head ?? "").digest("hex").slice(0, 16);
}
export function criticGate(verdict: CriticVerdict | null, stamp: string, enabled: boolean, currentHead?: string | null): { block: boolean; reason: string } {
	if (!enabled) return { block: false, reason: "" };
	if (verdict && verdict.stamp === stamp && verdict.verdict === "ok") return { block: false, reason: "" };
	const state = !verdict ? "no critic verdict yet" : verdict.stamp !== stamp ? (verdict.head !== undefined && verdict.head !== (currentHead ?? null) ? `the critic verdict is stale: it was given for HEAD ${(verdict.head ?? "?").slice(0, 7)}, the repository is at ${(currentHead ?? "?").slice(0, 7)} now — the verdict belongs to the state before that landed (a commit made in the same call as the critic, or during its review); commit first, then call the critic in a call of its own, then goal_complete` : "the critic verdict is stale: the plan or the repository changed since it") : `the critic said not_ok (${verdict.findings.map((f) => f.kind).join(", ") || "no kinds"})`;
	const again = verdict && verdict.stamp === stamp && verdict.verdict === "not_ok" && verdict.runs >= 2;
	return {
		block: true,
		reason: `resilience: goal_complete is blocked — ${state}. Call the \`critic\` tool (a bounded review of the plan and its evidence table), fix what it finds and call it once more${again ? ". The same finding repeated: stop fixing and call goal_wait with the question and the finding for the operator" : ""}.`,
	};
}
/** steering_check over the event bus: `tool_call` handlers have no executeTool, so the cartographer answers a tagged request. Null when nobody answers. */
const STEERING_REQUEST = "pi-cartograph/steering-check";
const STEERING_RESPONSE = "pi-cartograph/steering-check/result";
type EventBus = { on(name: string, handler: (payload: unknown) => void): () => void; emit(name: string, payload: unknown): void };
const busOf = (pi: ExtensionAPI): EventBus | null => {
	const bus = (pi as unknown as { events?: unknown }).events;
	return bus && typeof bus === "object" ? (bus as EventBus) : null;
};
function requestSteeringCheck(pi: ExtensionAPI, repo: string, timeoutMs = 8000): Promise<{ repo: string; errors: number; warnings: number; violations: Array<{ kind: string; file: string; message: string }> } | null> {
	return new Promise((resolve) => {
		const bus = busOf(pi);
		if (!bus) return resolve(null);
		const requestId = randomUUID();
		let done = false;
		let stop = () => undefined as void;
		const finish = (value: { repo: string; errors: number; warnings: number; violations: Array<{ kind: string; file: string; message: string }> } | null) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			stop();
			resolve(value);
		};
		stop = bus.on(STEERING_RESPONSE, (payload) => {
			const answer = payload as { requestId?: string; counts?: { errors?: number; warnings?: number }; violations?: Array<{ severity?: string; kind: string; file: string; message: string }> };
			if (answer.requestId !== requestId) return;
			finish(answer.counts ? { repo, errors: Number(answer.counts.errors ?? 0), warnings: Number(answer.counts.warnings ?? 0), violations: (answer.violations ?? []).filter((v) => v.severity === "error").slice(0, 12).map((v) => ({ kind: v.kind, file: v.file, message: v.message })) } : null);
		});
		const timer = setTimeout(() => finish(null), timeoutMs);
		bus.emit(STEERING_REQUEST, { requestId, repo });
	});
}
const hasSteeringRoot = (dir: string): boolean => {
	try {
		const dirMd = join(dir, ".pi", "steering");
		return existsSync(dirMd) && readdirSync(dirMd).some((n) => /[.]md$/i.test(n));
	} catch {
		return false;
	}
};
const COMMIT_RE = /\bgit\b[^\n;&|]*\bcommit\b/;
const GIT_DIR_RE = /\bgit\s+-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/;
/** Every `cd <dir>` before the commit; the last one wins when `git -C` is absent. */
const CD_RE = /(?:^|&&\s*|;\s*|\n\s*)cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?=&&|;|\n|$)/g;
const ALLOW_TAG_RE = /\[steering-allow:[^\]]*\]/;
/** The bash tool hands MSYS paths (`/f/Projects/x`); node cannot resolve them. */
const msysToWindows = (p: string): string => {
	const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
	return m ? `${m[1].toUpperCase()}:/${m[2]}` : p;
};
/** The directory of one `git … commit` match: `git -C`, else the last `cd` before it, else the session's. */
export function commitDirectory(command: string, cwd: string): string {
	return commitDirectories(command, cwd)[0] ?? cwd;
}
const COMMIT_RE_G = /\bgit\b[^\n;&|]*\bcommit\b/g;
/** Every `git … commit` of a command with its own directory: one bash call may commit in several repositories. */
export function commitDirectories(command: string, cwd: string): string[] {
	const dirs: string[] = [];
	for (const m of command.matchAll(COMMIT_RE_G)) {
		const gitC = GIT_DIR_RE.exec(m[0]);
		let dir: string;
		if (gitC) dir = resolve(cwd, msysToWindows(gitC[1] ?? gitC[2] ?? gitC[3] ?? "."));
		else {
			let last: string | null = null;
			for (const c of command.slice(0, m.index ?? 0).matchAll(CD_RE)) last = c[1] ?? c[2] ?? c[3] ?? null;
			dir = last ? resolve(cwd, msysToWindows(last)) : cwd;
		}
		if (!dirs.includes(dir)) dirs.push(dir);
	}
	return dirs;
}
type SteeringCheck = Awaited<ReturnType<typeof requestSteeringCheck>>;
/** Pure decision of the commit gate: silent without a steering root, never blocks on its own failure, lists the violations and the two explicit ways out. */
export function commitGateDecision(command: string | undefined, hasRoot: boolean, check: SteeringCheck, enabled: boolean): { block: boolean; reason: string; log?: string } {
	if (!enabled || typeof command !== "string" || !COMMIT_RE.test(command)) return { block: false, reason: "" };
	if (!hasRoot) return { block: false, reason: "" };
	if (ALLOW_TAG_RE.test(command)) return { block: false, reason: "", log: "steering gate: commit allowed by tag" };
	if (!check) return { block: false, reason: "", log: "steering gate: steering_check unavailable, commit not checked" };
	if (check.errors === 0) return { block: false, reason: "", log: `steering gate: clean (${check.warnings} warnings)` };
	const lines = check.violations.map((v) => `- ${v.kind}: ${v.file} — ${v.message}`);
	return { block: true, log: `steering gate: commit blocked (${check.errors} errors in ${check.repo})`, reason: [`resilience: this commit is blocked — steering_check reports ${check.errors} error${check.errors === 1 ? "" : "s"} in ${check.repo}:`, ...lines, check.violations.length < check.errors ? `- … ${check.errors - check.violations.length} more` : "", "Two ways out, both explicit: fix the violations, or declare the exception — an `allow` rule in the structure block, or the tag `[steering-allow: reason]` in the commit message."].filter(Boolean).join(NL) };
}
/** The completion gate: the critic's verdict must carry a clean steering check of every repository it looked at. */
export function verdictSteeringGate(verdict: CriticVerdict | null, enabled: boolean): { block: boolean; reason: string } {
	if (!enabled) return { block: false, reason: "" };
	const rows = verdict?.steering ?? [];
	if (!rows.length) return { block: true, reason: "resilience: goal_complete is blocked — no steering check is recorded for this plan state. Call the `critic` tool: it runs steering_check on the plan's repository and on the session's, and records the result with its verdict." };
	const bad = rows.filter((r) => r.unavailable || r.errors > 0);
	if (!bad.length) return { block: false, reason: "" };
	const parts = bad.map((r) => (r.unavailable ? `${r.repo}: steering_check unavailable (load pi-cartograph and call the critic again)` : `${r.repo}: ${r.errors} error${r.errors === 1 ? "" : "s"}`));
	return { block: true, reason: "resilience: goal_complete is blocked — steering_check is not clean: " + parts.join("; ") + ". Fix them, or declare the exceptions (an 'allow' rule in the structure block), then call the critic once more." };
}
type DelegationEvents = { REQUEST: string; RESPONSE: string; UPDATE: string };
let delegationEvents: DelegationEvents | null | undefined;
async function loadDelegationEvents(): Promise<DelegationEvents> {
	if (delegationEvents) return delegationEvents;
	const name = "pi-subagents/delegation";
	const pick = (mod: Record<string, string>) => ({ REQUEST: mod.SUBAGENT_DELEGATION_REQUEST_EVENT, RESPONSE: mod.SUBAGENT_DELEGATION_RESPONSE_EVENT, UPDATE: mod.SUBAGENT_DELEGATION_UPDATE_EVENT });
	try {
		// pi-subagents lives in the agent dir's npm root: resolve it from there, fall back to a plain import
		const req = createRequire(join(agentDir(), "npm", "node_modules", "_resilience.cjs"));
		const mod = (await import(pathToFileURL(req.resolve(name)).href)) as Record<string, string>;
		delegationEvents = pick(mod);
	} catch {
		const mod = (await import(name)) as Record<string, string>;
		delegationEvents = pick(mod);
	}
	return delegationEvents;
}
const CRITIC_AGENT = "critic";
export function parseCritic(text: string): { verdict: "ok" | "not_ok"; findings: CriticFinding[]; notes: string[] } {
	const findings: CriticFinding[] = [];
	const notes: string[] = [];
	let verdict: "ok" | "not_ok" = "not_ok";
	for (const line of text.split(NL)) {
		const f = /^FINDING[|]([^|]+)[|](.+)$/.exec(line.trim());
		// `FINDING|none|…` (and `FINDING|ok|…`) is the reviewer saying nothing remains — a note, not a finding; the live case of 2026-12-12 turned an ok into a not_ok
		if (f && /^(none|ok)$/i.test(f[1].trim())) notes.push(line.trim());
		else if (f) findings.push({ kind: f[1].trim(), text: f[2].trim() });
		if (/^VERDICT[|]ok\b/.test(line.trim())) verdict = "ok";
		else if (line.trim() && !f) notes.push(line.trim());
	}
	return { verdict: findings.length && verdict === "ok" ? "not_ok" : verdict, findings, notes };
}
function runGit(cwd: string, args: string[]): string | null {
	try {
		return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
	} catch {
		return null;
	}
}
/** A plan named by a relative path in the objective is resolved against the session's directory when the file is there. */
export function resolvePlanPath(objective: string, planPath: string | null, cwd: string): string | null {
	if (planPath) return planPath;
	const rel = /(?:^|[\s`"'(])([^\s`"'()]+?[.]md)(?=$|[\s`"')])/i.exec(objective);
	if (!rel) return null;
	const candidate = resolve(cwd, rel[1]);
	return existsSync(candidate) ? candidate : null;
}
const currentStamp = (ctx: ExtensionContext): { stamp: string; head: string | null; objective: string; planPath: string | null; planText: string | null; repo: string } => {
	const goal = goalContext(ctx.sessionManager.getBranch() as unknown as ReadonlyArray<Record<string, unknown>>);
	const objective = goal.objective;
	const planPath = resolvePlanPath(objective, goal.planPath, ctx.cwd);
	const planText = planPath && existsSync(planPath) ? readFileSync(planPath, "utf-8") : null;
	const repo = planPath ? runGit(dirname(planPath), ["rev-parse", "--show-toplevel"]) ?? dirname(planPath) : ctx.cwd;
	const head = runGit(repo, ["rev-parse", "HEAD"]);
	return { stamp: criticStamp(objective, planText, head), head, objective, planPath, planText, repo };
};
/** A follow-up review: the previous findings and what the previous run already held, against the current state; one sonic test; a small budget. */
export function followUpTask(input: { planPath: string | null; objective: string; repo: string; log: string; findings: CriticFinding[]; report: string; previousText?: string }): string {
	const held = (input.previousText ?? "").split(NL).filter((l) => /^- critic: (held|NOT_CHECKED)/.test(l)).map((l) => l.slice(9)).join(NL);
	return [
		"Follow-up review of a plan after a not_ok verdict.",
		"When no finding remains, write no FINDING| line at all — say it in plain text or in SONIC|; a line of the form FINDING|none|... is read as a finding by the gate's parser.",
		`Plan: ${input.planPath ?? "(no plan file)"}`,
		`Objective: ${input.objective}`,
		`Repository: ${input.repo}`,
		"Recent commits:" + NL + input.log,
		input.report ? "The agent's report on the fixes:" + NL + input.report : "",
		"The previous findings (verify each against the state as it is now; do not open new fronts unless a fix clearly broke something):" + NL + input.findings.map((f) => `- ${f.kind}: ${f.text}`).join(NL),
		held ? "Verified and held by the previous run — do not verify again unless the report says these changed:" + NL + held.slice(0, 6000) : "",
		"Budget: at most 5 tool calls (soft 3). Read the places the findings name, compare with the current files, run one quick sonic test on one finding if a number is involved, and answer with the protocol (STEERING and VERDICT lines; SONIC when you ran one).",
	].filter(Boolean).join(NL + NL);
}
/** The follow-up runs on the cheap model: it reads named places and compares. */
export const CRITIC_FOLLOWUP_MODEL = "zai/glm-5.3-flash";
/** Budgets of the two critic modes: the soft count is advice in the prompt, the hard count blocks the tools — then the verdict must come. */
export function criticRequest(cur: { objective: string; planPath: string | null; repo: string }, requestId: string, task: string, followUp: boolean): Record<string, unknown> {
	return {
		requestId,
		ownerRunId: `critic-${requestId.slice(0, 8)}`,
		nodeId: "critic",
		agent: CRITIC_AGENT,
		task,
		context: "fresh",
		cwd: cur.repo,
		result: { kind: "text" },
		timeoutMs: 15 * 60 * 1000,
		thinking: "medium",
		...(followUp ? { model: CRITIC_FOLLOWUP_MODEL } : {}),
		toolBudget: followUp ? { soft: 3, hard: 6, block: "*" } : { soft: 10, hard: 20, block: "*" },
	};
}
/** Consecutive not_ok verdicts are kept; outside a goal the third stops further runs unless forced — in goal mode autonomy wins and the critic keeps running. */
export const CRITIC_STREAK_CAP = 3;
export function nextStreak(previous: CriticVerdict | null, verdict: "ok" | "not_ok"): number {
	if (verdict === "ok") return 0;
	return previous && previous.verdict === "not_ok" ? (previous.streak ?? 1) + 1 : 1;
}
export function criticRefusal(verdict: CriticVerdict | null, allowed: boolean): string | null {
	if (allowed || !verdict || verdict.verdict !== "not_ok" || (verdict.streak ?? 1) < CRITIC_STREAK_CAP) return null;
	return `critic: ${verdict.streak} not_ok verdicts in a row and no active goal — another run would cost ~15 model turns to find what the last three found: a systematic error in the plan, not a missed detail. Fix the plan by hand or ask the operator; a forced run is critic with force: true.`;
}
/** What the critic does about tests: analyse the attached results, then one quick independent check of its own. */
export const CRITIC_TEST_RULES = "Test results: the agent's latest outputs are attached above when given — analyse them (do they cover the claims, do the counts match the table, does anything contradict the report); do not re-run the suites 1:1. Then run one quick independent check of your own design of a central claim, under a minute, from a different angle than the agent took, and report it as `SONIC|<claim>|<how>|<what it showed>`.";
export function criticTask(input: { planPath: string | null; objective: string; repo: string; log: string; report: string; testResults: string }): string {
	return [
		`Plan: ${input.planPath ?? "(no plan file: the objective itself is the definition of done)"}`,
		`Objective: ${input.objective}`,
		`Repository: ${input.repo}`,
		"Recent commits:" + NL + input.log,
		input.report ? "The agent's final report:" + NL + input.report : "",
		input.testResults ? "The agent's latest test results (attached by the critic tool; analyse, do not re-run):" + NL + input.testResults : "",
		"Review the plan and its requirement-to-evidence table against the real state, under your tool budget, and answer with the protocol.",
		CRITIC_TEST_RULES,
	].filter(Boolean).join(NL + NL);
}
async function runCritic(pi: ExtensionAPI, ctx: ExtensionContext, report: string, onStatus: (text: string | undefined) => void, steering: CriticVerdict["steering"] = undefined, testResults = "", followUp = false): Promise<{ text: string; verdict: CriticVerdict | null }> {
	const events = await loadDelegationEvents();
	const cur = currentStamp(ctx);
	if (!cur.objective) return { text: "critic: no active /goal on this branch — nothing to review (pass the plan path in a goal, or review by hand)", verdict: null };
	const log = runGit(cur.repo, ["log", "--oneline", "-n", "60"]) ?? "(git log unavailable)";
	const previousForTask = readVerdict();
	const task = followUp && previousForTask?.verdict === "not_ok" ? followUpTask({ planPath: cur.planPath, objective: cur.objective, repo: cur.repo, log, findings: previousForTask.findings, report, previousText: readCriticText() }) : criticTask({ planPath: cur.planPath, objective: cur.objective, repo: cur.repo, log, report, testResults });
	const requestId = randomUUID();
	const request = criticRequest(cur, requestId, task, followUp && previousForTask?.verdict === "not_ok");
	const started = Date.now();
	return new Promise((resolve) => {
		const stopUpdate = pi.events.on(events.UPDATE, (payload: unknown) => {
			const update = payload as { requestId?: string; currentTool?: string; usage?: { turns?: number } };
			if (update.requestId !== requestId) return;
			onStatus(`critic: ${update.currentTool ?? "thinking"} · turn ${update.usage?.turns ?? "?"} · ${Math.round((Date.now() - started) / 1000)} s`);
		});
		const stopResponse = pi.events.on(events.RESPONSE, (payload: unknown) => {
			const response = payload as { requestId?: string; status: string; error?: string; usage?: { turns?: number; toolCalls?: number; input?: number; output?: number }; result?: { kind?: string; text?: string } };
			if (response.requestId !== requestId) return;
			stopUpdate();
			stopResponse();
			onStatus(undefined);
			const text = response.result?.kind === "text" ? (response.result.text ?? "") : "";
			if (!text) {
				resolve({ text: `critic: no answer (${response.status}${response.error ? `: ${response.error}` : ""})`, verdict: null });
				return;
			}
			const parsed = parseCritic(text);
			try {
				writeFileSync(criticTextFile(), text, "utf-8");
			} catch {
				/* best effort */
			}
			const previous = readVerdict();
			const sameKinds = previous && previous.stamp === cur.stamp && previous.verdict === "not_ok" && previous.findings.map((f) => f.kind).join(",") === parsed.findings.map((f) => f.kind).join(",");
			const verdict: CriticVerdict = { stamp: cur.stamp, head: cur.head, verdict: parsed.verdict, findings: parsed.findings, runs: parsed.verdict === "not_ok" && sameKinds ? previous.runs + 1 : 1, ts: new Date().toISOString(), streak: nextStreak(previous, parsed.verdict), ...(steering?.length ? { steering } : {}) };
			writeVerdict(verdict);
			const usage = response.usage;
			const meta = `${response.status} · ${usage?.turns ?? "?"} turns · ${usage?.toolCalls ?? "?"} tool calls · ${((usage?.input ?? 0) + (usage?.output ?? 0)).toLocaleString("en-US")} tokens · ${Math.round((Date.now() - started) / 1000)} s`;
			resolve({ text: `# Critic: ${verdict.verdict}${verdict.runs > 1 ? ` (run ${verdict.runs}, same findings — a question for the operator)` : ""}` + NL + NL + [...parsed.findings.map((f) => `- ${f.kind}: ${f.text}`), ...(parsed.verdict === "ok" ? ["- ok: the critic approved this plan state"] : []), ...(verdict.steering ?? []).map((s) => "- steering: " + s.repo + ": " + (s.unavailable ? "steering_check unavailable" + "" : `${s.errors} errors, ${s.warnings} warnings`)), ...parsed.notes.map((n) => `- critic: ${n}`), ...(parsed.verdict === "not_ok" ? ["", "Before calling again: fix each finding's class across the plan, not the instance (grep for the pattern); re-audit for forward references and numbers without a source — steering_check flags ticked promises since pi-cartograph 0.2.5; then call critic with followUp: true (a delta review, at most 5 calls). In goal mode the critic keeps running as long as it takes; outside a goal, three not_ok verdicts in a row stop it until forced."] : []), "", meta].join(NL), verdict });
		});
		pi.events.emit(events.REQUEST, request);
	});
}

/** A command queued for the moment the agent settles: the file is sent as the user's message once and removed. */
const queuedCommandFile = (): string => join(agentDir(), "queued-command.txt");
const logLine = (text: string): void => {
	try {
		appendFileSync(join(agentDir(), "resilience.log"), `${new Date().toISOString()} ${text}\n`, "utf-8");
	} catch {
		/* best effort */
	}
};

/** What the voice says about a blocked gate: the first lines of the reason, without the agent-facing instructions. */
export function gateSpeech(kind: "commit" | "goal_complete" | "watch", reason: string): string {
	const head = reason.split(NL).filter((l) => l.trim() && !/^Two ways out/.test(l)).slice(0, 3).map((l) => l.replace(/^-\s+/, "").replace(/^resilience: /, "").replace(/\.(?: Fix them| Call the `critic`).*$/, "."));
	return [kind === "commit" ? "Запор на коммит сработал." : kind === "watch" ? "Запор на запуск без сторожа сработал." : "Запор на завершение цели сработал.", ...head].join(" ").slice(0, 400);
}
/** What the voice says about a verdict: the verdict line and up to three findings. */
export function verdictSpeech(text: string): string {
	const verdict = /# Critic: (ok|not_ok)/.exec(text)?.[1];
	const findings = text.split(NL).filter((l) => /^- (?!ok:|steering:|critic: )[a-z_]+: /.test(l)).slice(0, 3).map((l) => l.slice(2, 180));
	const steering = /- steering: (.+)$/m.exec(text)?.[1];
	return ["Критик: вердикт — " + (verdict ?? "нет") + ".", findings.length ? "Замечания: " + findings.join("; ") : "Замечаний нет.", ...(steering ? ["Раскладка: " + steering] : [])].join(" ").slice(0, 600);
}
/** Lessons draft from a verdict's findings: dated lines under a dedicated heading; the agent edits them into lessons. */
export function criticDraftLines(findings: CriticFinding[], plan: string, date: string): string[] {
	return findings.map((f) => `- ${date} ${plan}: ${f.kind} — ${f.text}`);
}
export function appendCriticDraft(repo: string, lines: string[]): string | null {
	if (!lines.length) return null;
	const file = join(repo, "docs", "lessons.md");
	let text = "";
	try {
		text = readFileSync(file, "utf-8");
	} catch {
		text = "# Уроки и истории сборки" + NL;
	}
	const heading = "## Drafts from the critic";
	if (!text.includes(heading)) text = text.replace(/\s*$/, "") + NL + NL + heading + NL + NL + "Замечания критика как прозвучали; агент редактирует их в уроки выше." + NL;
	text = text.replace(/\s*$/, "") + NL + lines.join(NL) + NL;
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text, "utf-8");
		return file;
	} catch {
		return null;
	}
}

export default function (pi: ExtensionAPI): void {
	let currentCtx: ExtensionContext | null = null;
	let state = readState();
	let lastTriggerAt = 0;
	let reloadRequested = false;
	const recent = new Map<string, number>();

	// ---- Watches: liveness contracts for work that outlives the turn --------------------------------------------------------
	// The poller spends no model calls; a firing wakes this session once, with the facts, through the same door the
	// resurrect and the feeds use: `sendMessage` with triggerTurn while idle, queued as a follow-up while the agent runs.
	const watchService = createWatchService({
		file: join(agentDir(), "watches.json"),
		session: () => { try { return currentCtx?.sessionManager.getSessionId() ?? null; } catch { return null; } },
		cwd: () => { try { return currentCtx?.cwd ?? process.cwd(); } catch { return process.cwd(); } },
		pollMs: WATCH_POLL_MS,
		onLog: logLine,
		kill: (pid) => process.kill(pid), // only a watch with `kill` at its own deadline: what declared itself dead
		onWake: (text, firings) => {
			try {
				pi.sendMessage({ customType: "watch", content: text, display: true, details: { firings: firings.map((f) => ({ id: f.watch.id, reason: f.reason })) } }, { deliverAs: "followUp", triggerTurn: true });
			} catch {
				/* stale pi object after reload */
			}
			notify(currentCtx, `Сторож: ${firings.map((f) => `${f.watch.id} — ${f.reason}`).join(", ")}`, "warning");
		},
	});
	let disposeBackgroundWork: (() => void) | undefined;
	pi.on("session_shutdown", () => { watchService.stop(); disposeBackgroundWork?.(); disposeBackgroundWork = undefined; if (silenceTimer) clearInterval(silenceTimer); silenceTimer = undefined; });
	// One watch, two consumers: the armed watches are background work of their session, so `bg_wait` inside a turn waits on the same watch.
	// Silence inside a turn: a tool call with no update for SILENT_MINUTES is reported once and never interrupted — a long legitimate job must not be cut.
	const running = new Map<string, RunningCall>();
	let silenceTimer: NodeJS.Timeout | undefined;
	pi.on("tool_execution_start", (event: { toolCallId?: string; toolName?: string }) => {
		if (event.toolCallId) running.set(event.toolCallId, { toolCallId: event.toolCallId, toolName: event.toolName ?? "?", startedAt: Date.now(), lastUpdateAt: Date.now() });
	});
	pi.on("tool_execution_update", (event: { toolCallId?: string }) => { const call = event.toolCallId ? running.get(event.toolCallId) : undefined; if (call) call.lastUpdateAt = Date.now(); });
	pi.on("tool_execution_end", (event: { toolCallId?: string }) => { if (event.toolCallId) running.delete(event.toolCallId); });
	const reportSilence = (): void => {
		for (const call of silentCalls(running, Date.now(), SILENT_MINUTES)) {
			const minutes = Math.round((Date.now() - call.lastUpdateAt) / 60_000);
			logLine(`silence: ${call.toolName} ${call.toolCallId} silent for ${minutes} min (reported, not interrupted)`);
			try {
				pi.sendMessage({ customType: "silence", content: `**Инструмент \`${call.toolName}\` молчит ${minutes} мин** — вызов идёт, обновлений нет. Он не прерван: длинная законная работа не режется. Если это зависание — прерви сам и разберись.`, display: true, details: { toolCallId: call.toolCallId, minutes } }, { triggerTurn: false, deliverAs: "nextTurn" });
			} catch { /* stale pi object */ }
			notify(currentCtx, `Инструмент ${call.toolName} молчит ${minutes} мин — доложено, не прервано`, "warning");
		}
	};
	const watchSummary = (w: ReturnType<typeof watchService.list>[number]): string => `${w.id} ${w.state}${w.reason ? ` (${w.reason})` : ""} · ${w.log ? `лог ${w.log}${w.grep ? ` /${w.grep}/` : ""}` : w.file ? `файл ${w.file}` : `PID ${w.pid}`} · до ${fmtUntil(w.until)} · stall ${w.stallMin} мин · ${w.session.slice(0, 8)} · ${w.message.slice(0, 80)}`;
	const WATCH_USAGE = "watch add: --log <path> --grep <regex> | --file <path> | --pid <n>; until (ISO, HH:MM or +90m) and message are required; stall (minutes, default 30); kill only by decision. Actions: add, list, cancel <id>, extend <id> --until <time>.";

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
		// the watch poller: reads watches.json every tick, so a registry written before a crash is armed again here
		watchService.start();
		disposeBackgroundWork?.();
		disposeBackgroundWork = registerBackgroundWork(watchService);
		if (silenceTimer) clearInterval(silenceTimer);
		silenceTimer = setInterval(() => { try { reportSilence(); } catch { /* best effort */ } }, Math.min(WATCH_POLL_MS, 30_000));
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
	/** The reset time of the last usage-limit error, for pi-goal's recovery deadline; null when none, unparsable or past. */
	let limitHint: { at: number; capturedAt: number } | null = null;
	let lastSettledCtx: ExtensionContext | null = null;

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
	// The resume and the guard are session-scoped timers. /reload, a session switch and a fork emit `session_shutdown` for the old
	// extension instance and `session_start` for the new one, which re-arms both from the persisted state. The old instance's timer
	// must not survive that boundary: on 2026-12-11 23:47Z a guard left behind by the pre-reload instance fired, its callback read
	// `currentCtx.sessionManager` of a stale ctx, the runner threw inside a setTimeout callback and pi crashed (supervisor reopen).
	// Belt and braces: the shutdown clears both timers, and a timer that still fires reads the branch through a guard.
	pi.on("session_shutdown", () => {
		clearResumeTimer();
		clearGuardTimer();
		currentCtx = null;
		lastSettledCtx = null;
	});
	/** The branch of the live session, or null when the context is gone (after shutdown or reload): the caller stops, it does not reschedule. */
	const liveBranch = (): ReadonlyArray<Record<string, unknown>> | null => {
		if (!currentCtx) return [];
		try {
			return currentCtx.sessionManager.getBranch() as unknown as ReadonlyArray<Record<string, unknown>>;
		} catch (error) {
			logLine(`timers: the session context is gone after shutdown/reload (${String(error).slice(0, 120)}); this instance stops its timers`);
			return null;
		}
	};
	const scheduleGuard = (guard: Guard): void => {
		clearGuardTimer();
		persistGuard(guard);
		const wait = Math.min(Math.max(1000, guard.at - Date.now()), 2 ** 31 - 1); // a far-future provider hint must not overflow the 32-bit timer
		guardTimer = setTimeout(() => {
			guardTimer = null;
			const entries = liveBranch();
			if (entries === null) return;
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
	const classify = (message: string): { kind: "limit" | "transient" | "none"; firstAt: number; resetAt: number | null } => {
		const lower = message.toLowerCase();
		if (lower.includes("429") || lower.includes("usage limit") || lower.includes("rate limit")) {
			const marker = "reset at ";
			const start = message.indexOf(marker);
			const parts = start >= 0 ? message.slice(start + marker.length, start + marker.length + 19).split(/[- :]/).map(Number) : [];
			// The provider prints the reset time in its own zone (UTC+8); a wrong guess only costs an extra 20-minute wait.
			const parsed = parts.length >= 6 && parts.every(Number.isFinite) ? Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3] - 8, parts[4], parts[5]) : NaN;
			return { kind: "limit", resetAt: Number.isFinite(parsed) ? parsed : null, firstAt: Number.isFinite(parsed) ? Math.max(parsed, Date.now()) + Math.min(60_000, RETRY_MS) : Date.now() + Math.round(LIMIT_STEP_MS / 2) };
		}
		if (FATAL_MARKERS.some((t) => lower.includes(t))) return { kind: "none", firstAt: 0, resetAt: null };
		return TRANSIENT_MARKERS.some((t) => lower.includes(t)) ? { kind: "transient", firstAt: Date.now() + LADDER[0], resetAt: null } : { kind: "none", firstAt: 0, resetAt: null };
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
		lastSettledCtx = ctx;
		if (event.aborted || !lastRunError) {
			// A clean settle, or a user abort, ends any resurrection cycle the user has taken over.
			if (!lastRunError && state.pendingResume) {
				clearResumeTimer();
				persistResume(null);
			}
			if (!lastRunError && limitHint && limitHint.at <= Date.now()) limitHint = null;
			lastRunError = null;
			return;
		}
		const error = lastRunError;
		lastRunError = null;
		const { kind, firstAt, resetAt } = classify(error.message);
		// the reset time the provider printed: served to pi-goal over the public usage bus (it reads hints only from there)
		limitHint = kind === "limit" && resetAt !== null && resetAt > Date.now() ? { at: resetAt, capturedAt: Date.now() } : null;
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

	// ---- Usage hint service (public usage:query:v1 / usage:capabilities:v1) -----------------------------------------------------------------
	// pi-goal reads a reset hint only from this bus, never from the error text; without a service it polls every 15 minutes
	// (seen: ten continuation attempts in the 2.5 hours before a reset). resilience knows the time the provider printed,
	// so it answers for zai with one bucket: the 5-hour request window, keyed to the current model.
	const USAGE_PROVIDER = "zai";
	const usageCtx = (): ExtensionContext | null => currentCtx ?? lastSettledCtx;
	const usageScopeOk = (req: { session?: unknown; sessionId?: unknown }): boolean => {
		const ctx = usageCtx();
		if (!ctx?.sessionManager || typeof ctx.sessionManager.getSessionId !== "function") return false;
		return req.session === ctx.sessionManager && req.sessionId === ctx.sessionManager.getSessionId();
	};
	const usageModel = (): { id?: string; name?: string; provider?: string } | undefined => (usageCtx() as unknown as { model?: { id?: string; name?: string; provider?: string } } | null)?.model;
	pi.events.on("usage:capabilities:v1", (payload: unknown) => {
		const req = payload as { session?: unknown; sessionId?: string; providerId?: string; respond(result: unknown): boolean };
		if (!req || typeof req.respond !== "function" || !usageScopeOk(req)) return;
		const providerId = req.providerId ?? usageModel()?.provider;
		const supported = providerId === USAGE_PROVIDER;
		req.respond({ status: "ready", providerId, supported, measurements: supported ? ["reset-time"] : [], supportsRefresh: supported });
	});
	pi.events.on("usage:query:v1", (payload: unknown) => {
		const req = payload as { session?: unknown; sessionId?: string; providerId?: string; respond(result: unknown): boolean };
		if (!req || typeof req.respond !== "function" || !usageScopeOk(req)) return;
		const model = usageModel();
		const providerId = req.providerId ?? model?.provider;
		if (providerId !== USAGE_PROVIDER) {
			req.respond({ status: "unavailable", providerId, reason: "unsupported", message: "resilience carries reset hints for zai only" });
			return;
		}
		const modelKeys = [...new Set([model?.id, model?.name].filter((x): x is string => typeof x === "string" && !!x))];
		const hint = limitHint && limitHint.at > Date.now() ? limitHint : null;
		if (!hint || !modelKeys.length) {
			req.respond({ status: "unavailable", providerId, reason: hint ? "no-model" : "cache-miss", message: hint ? "no model selected" : "no usage-limit error with a reset time seen in this session, or its time has passed" });
			return;
		}
		// pi-goal accepts a hint only when the report was captured at or after its query began (usage-reset.ts: report.capturedAt < startedAt → unusable): the report is made now, the error's own time goes to the notes
		const now = Date.now();
		req.respond({ status: "ready", providerId: USAGE_PROVIDER, source: "refresh", expiresAt: hint.at, report: { providerId: USAGE_PROVIDER, providerName: "Z.ai", capturedAt: now, source: "resilience: the reset time printed by the last usage-limit error", semantics: { kind: "api-key", label: "coding plan, 5-hour request window" }, buckets: [{ id: "5h-requests", label: "requests in the 5-hour window", modelKeys, remaining: 0, unit: "count", period: "5h", windowMinutes: 300, resetsAt: hint.at }], metrics: [], notes: [`remaining 0 until the reset: the window was exhausted when the error was seen at ${new Date(hint.capturedAt).toISOString()}`] } });
		logLine(`usage hint served: reset at ${new Date(hint.at).toISOString()} for ${modelKeys.join(", ")}`);
	});

	// ---- Critic: the tool, the switch and the gate on goal_complete ----------------------------------------------------------------
	pi.registerTool({
		name: "critic",
		label: "Critic",
		description: "One bounded review of the plan and its evidence by the critic subagent before goal_complete; pass the agent's test results to analyse; followUp for a delta review after a not_ok.",
		promptSnippet: "Bounded plan review before goal_complete",
		parameters: Type.Object({ report: Type.Optional(Type.String({ description: "The agent's final report to review alongside the plan" })), testResults: Type.Optional(Type.String({ description: "The latest test outputs (summaries with counts); the critic analyses them instead of" })), followUp: Type.Optional(Type.Boolean({ description: "A delta review after a not_ok: verify the previous findings against the current state," })), force: Type.Optional(Type.Boolean({ description: "Run even after three not_ok verdicts in a row — only by the operator's decision" })) }),
		async execute(_id, raw, signal, _onUpdate, ctx) {
			if (state.criticEnabled === false) return { content: [{ type: "text", text: "critic is switched off; /resilience critic on enables it" }], details: {}, terminate: false };
			const p = (raw ?? {}) as { report?: string; testResults?: string; followUp?: boolean; force?: boolean };
			const inGoal = !!goalContext(ctx.sessionManager.getBranch() as unknown as ReadonlyArray<Record<string, unknown>>).objective;
			const refusal = criticRefusal(readVerdict(), !!p.force || inGoal);
			if (refusal) return { content: [{ type: "text", text: refusal }], details: {}, isError: true };
			// steering_check of the plan's repository and of the session's, recorded with the verdict: the completion gate reads it
			const cur = currentStamp(ctx);
			const steering: NonNullable<CriticVerdict["steering"]> = [];
			for (const repo of [...new Set([cur.repo, ctx.cwd])]) steering.push((await requestSteeringCheck(pi, repo)) ?? { repo, errors: -1, warnings: -1, unavailable: true });
			let r = await runCritic(pi, ctx, p.report ?? "", (text) => (text ? notify(currentCtx, text) : undefined), steering, p.testResults ?? "", !!p.followUp);
			logLine(`critic: ${r.verdict ? `${r.verdict.verdict} run ${r.verdict.runs}` : "no verdict"}`);
			// the state may move while the review runs (a commit in the same codemode call, or the critic's own step): the verdict belongs to the state it started on, and the result says so
			const after = currentStamp(ctx);
			if (r.verdict && after.stamp !== cur.stamp) {
				logLine(`critic: the state moved during the review: HEAD ${(cur.head ?? "?").slice(0, 7)} -> ${(after.head ?? "?").slice(0, 7)}, plan ${cur.planText === after.planText ? "unchanged" : "changed"}`);
				const note = `**Вердикт относится к прежнему состоянию**: во время обзора HEAD изменился с ${(cur.head ?? "?").slice(0, 7)} на ${(after.head ?? "?").slice(0, 7)}${cur.planText === after.planText ? "" : ", план изменён"} — commit и critic в одном вызове codemode соревнуются за HEAD. Закончи коммит, вызови critic отдельным вызовом и только затем goal_complete.`;
				r = { ...r, text: note + NL + NL + (r.text ?? "") };
			}
			// heard in the critic's voice, and the findings filed as a lessons draft for the agent to edit
			if (r.text) pi.events.emit("pi-voice/announce", { kind: "verdict", text: verdictSpeech(r.text) });
			if (r.verdict?.findings.length) {
				const file = appendCriticDraft(cur.repo, criticDraftLines(r.verdict.findings, cur.planPath ? basename(cur.planPath) : "plan", new Date().toISOString().slice(0, 10)));
				if (file) logLine(`critic draft: ${r.verdict.findings.length} finding(s) appended to ${file}`);
			}
			return { content: [{ type: "text", text: r.text }], details: r.verdict ?? {}, isError: !r.verdict || r.verdict.verdict !== "ok" };
		},
	});
	// ---- The watch tool: the agent registers, lists, cancels and extends the liveness contracts --------------------------
	const sessionId = (ctx: ExtensionContext): string => { try { return ctx.sessionManager.getSessionId(); } catch { return ""; } };
	pi.registerTool({
		name: "watch",
		label: "Watch",
		description: "A liveness contract for work that outlives the turn: wake this session when a detached chain writes a marker to a log, its marker file appears, its PID exits, its log falls silent or its deadline passes — the wake carries the facts. Register before launching a detached process; the gate blocks a launch without one.",
		promptSnippet: "Watches for detached chains",
		parameters: Type.Object({
			action: Type.String({ description: "add, list, cancel or extend" }),
			id: Type.Optional(Type.String({ description: "The watch id for cancel and extend" })),
			log: Type.Optional(Type.String({ description: "Log to poll: the last 4 KB are matched against grep and watched for silence" })),
			grep: Type.Optional(Type.String({ description: "Regex that marks the chain finished or failed (DONE|FAIL|Traceback)" })),
			file: Type.Optional(Type.String({ description: "Marker file whose appearance is the event" })),
			pid: Type.Optional(Type.Number({ description: "Process whose exit is the event" })),
			until: Type.Optional(Type.String({ description: "Deadline as ISO, HH:MM or +90m: the wake comes even when nothing happened; required for add" })),
			stall: Type.Optional(Type.Number({ description: "Minutes the log may stay unchanged before the stall wake; default 30" })),
			message: Type.Optional(Type.String({ description: "What to do when woken, with the plan's task named; required for add" })),
			kill: Type.Optional(Type.Boolean({ description: "Terminate the PID at the deadline — only for cheap chains, by decision" })),
		}),
		async execute(_id, raw, _signal, _onUpdate, ctx) {
			const p = (raw ?? {}) as { action?: string; id?: string; log?: string; grep?: string; file?: string; pid?: number; until?: string; stall?: number; message?: string; kill?: boolean };
			const action = (p.action ?? "list").trim();
			const mine = watchService.list().filter((w) => w.session === sessionId(ctx));
			if (action === "list") {
				const armed = mine.filter((w) => w.state === "armed");
				return { content: [{ type: "text", text: (armed.length ? armed.map(watchSummary).join("\n") : "активных сторожей нет") + `\nвсего записей: ${mine.length}; опрос каждые ${Math.round(WATCH_POLL_MS / 1000)} с` }], details: { armed: armed.length } };
			}
			if (action === "cancel") {
				const w = p.id ? watchService.cancel(p.id) : null;
				return w ? { content: [{ type: "text", text: `сторож ${w.id} отменён` }], details: { id: w.id } } : { content: [{ type: "text", text: `сторож ${p.id ?? "?"} не найден среди сторон этой сессии; watch list` }], isError: true, details: {} };
			}
			if (action === "extend") {
				const until = p.until ? parseUntil(p.until, Date.now()) : null;
				const w = p.id && until ? watchService.extend(p.id, until) : null;
				return w ? { content: [{ type: "text", text: `сторож ${w.id}: дедлайн продлён до ${fmtUntil(w.until)}` }], details: { id: w.id, until: w.until } } : { content: [{ type: "text", text: `нужны id и until в будущем; ${WATCH_USAGE}` }], isError: true, details: {} };
			}
			if (action === "add") {
				const until = p.until ? parseUntil(p.until, Date.now()) : null;
				const untilOk = until !== null && until > Date.now();
				const source = p.log || p.file || p.pid;
				if (!untilOk || !p.message?.trim() || !source || (p.log && !p.grep && !p.pid)) {
					return { content: [{ type: "text", text: `сторож не зарегистрирован: ${!source ? "нужен источник — log (+grep или pid), file или pid; " : ""}${!untilOk ? "нужен until в будущем; " : ""}${!p.message?.trim() ? "нужно message; " : ""}${p.log && !p.grep && !p.pid ? "log требует grep или pid; " : ""}${WATCH_USAGE}` }], isError: true, details: {} };
			}
				const w = watchService.add({ log: p.log, grep: p.grep, file: p.file, pid: p.pid, until: until as number, stallMin: p.stall, message: p.message.trim(), kill: p.kill === true });
				return { content: [{ type: "text", text: `сторож ${w.id} зарегистрирован до ${fmtUntil(w.until)}: ${w.log ? `лог ${w.log}${w.grep ? ` /${w.grep}/` : ""}` : w.file ? `файл ${w.file}` : ""}${w.pid ? ` PID ${w.pid}` : ""}; stall ${w.stallMin} мин${w.kill ? "; процесс будет завершён на дедлайне" : ""}${(() => { const same = mine.filter((o) => o.id !== w.id && o.state === "armed" && ((w.log && o.log === w.log) || (w.pid && o.pid === w.pid))); return same.length ? `. Внимание: тот же источник уже сторожат ${same.map((o) => o.id).join(", ")} —.cancel их, если это повторная регистрация` : ""; })()}. Запускай цепочку.` }], details: { id: w.id, until: w.until } };
			}
			return { content: [{ type: "text", text: `неизвестное действие ${action}; ${WATCH_USAGE}` }], isError: true, details: {} };
		},
	});
	pi.on("tool_call", async (event: { toolName: string; input?: Record<string, unknown> }, ctx: ExtensionContext) => {
		if (event.toolName === "goal_complete") {
			const cur = currentStamp(ctx);
			const gate = criticGate(readVerdict(), cur.stamp, state.criticEnabled !== false, cur.head);
			if (gate.block) {
				logLine("critic gate: goal_complete blocked");
				pi.events.emit("pi-voice/announce", { kind: "block", text: gateSpeech("goal_complete", gate.reason) });
				return { block: true, reason: gate.reason };
			}
			const steering = verdictSteeringGate(readVerdict(), state.steeringGate !== false);
			if (steering.block) {
				logLine("steering gate: goal_complete blocked");
				pi.events.emit("pi-voice/announce", { kind: "block", text: gateSpeech("goal_complete", steering.reason) });
			}
			return steering.block ? { block: true, reason: steering.reason } : undefined;
		}
		if (event.toolName === "bash") {
			// the commit gate: every `git commit` of the command in its own directory; a directory with a steering root runs steering_check first
			const command = event.input?.command;
			if (typeof command !== "string") return undefined;
			// the watch gate: a detached launch needs an armed watch of this session, or the explicit exception tag
			const armed = watchService.list().filter((w) => w.state === "armed" && w.session === sessionId(ctx)).length;
			const gateW = watchGateDecision(command, armed, state.watchGate !== false);
			if (gateW.block) {
				logLine("watch gate: detached launch blocked");
				pi.events.emit("pi-voice/announce", { kind: "block", text: gateSpeech("watch", gateW.reason) });
				return { block: true, reason: gateW.reason };
			}
			if (!COMMIT_RE.test(command)) return undefined;
			const dirs = commitDirectories(command, ctx.cwd).filter(hasSteeringRoot);
			if (!dirs.length) return undefined;
			for (const dir of dirs) {
				const decision = commitGateDecision(command, true, await requestSteeringCheck(pi, dir), state.steeringGate !== false);
				if (decision.log) logLine(decision.log);
				if (decision.block) {
					pi.events.emit("pi-voice/announce", { kind: "block", text: gateSpeech("commit", decision.reason) });
					return { block: true, reason: decision.reason };
				}
			}
			return undefined;
		}
		return undefined;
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
		description: "Reload extensions, skills, prompts and context files after this response ends; call it last in a turn that changed extension code on disk.",
		promptSnippet: "Self-service /reload after this turn (extensions, skills, prompts, context files)",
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
		if (args.trim() === "critic off" || args.trim() === "critic on") {
			state = { ...state, criticEnabled: args.trim() === "critic on" };
			writeState(state);
			const v = readVerdict();
			notify(ctx, `resilience: критик (запор goal_complete) ${state.criticEnabled ? "ВКЛ" : "ВЫКЛ"}; вердикт: ${v ? `${v.verdict} от ${v.ts.slice(11, 19)}, прогон ${v.runs}` : "нет"}`);
		return;
		}
		if (args.trim() === "watch" || args.trim().startsWith("watch ")) {
			const rest = args.trim().slice(5).trim();
			if (rest.startsWith("cancel ")) {
				const w = watchService.cancel(rest.slice(7).trim());
				notify(ctx, w ? `resilience: сторож ${w.id} отменён` : "resilience: сторож не найден");
				return;
			}
			const all = watchService.list();
			notify(ctx, all.length ? all.map(watchSummary).join("\n") : "resilience: сторожей нет; агент регистрирует их инструментом watch");
			return;
		}
		if (args.trim() === "watch-gate off" || args.trim() === "watch-gate on") {
			state = { ...state, watchGate: args.trim() === "watch-gate on" };
			writeState(state);
			notify(ctx, `resilience: запор на запуск без сторожа ${state.watchGate ? "ВКЛ" : "ВЫКЛ"}`);
			return;
		}
		if (args.trim() === "steering off" || args.trim() === "steering on") {
			state = { ...state, steeringGate: args.trim() === "steering on" };
			writeState(state);
			notify(ctx, `resilience: запоры steering (коммит и goal_complete) ${state.steeringGate ? "ВКЛ" : "ВЫКЛ"}`);
			return;
		}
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
	pi.registerCommand("resilience", { description: "Resilience state and feeds", handler: report });
}

// Type-check: npm install && npx tsc -p tsconfig.json (devDependencies pin the types pi 1.7.0 ships); the extension copies fall back to ../tsconfig.json; node_modules sit next to every copy.
