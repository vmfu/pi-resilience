// Unit test of the quota untangling (resilience and pi-goal): with a goal that owns the loop resilience yields and
// stands guard, waking the goal with /goal resume only when it has not moved past the deadline; without a goal
// resilience resumes the turn itself, as before. Runs against the TypeScript source compiled on the fly.
//
// Needs pi's agent dir (PI_CODING_AGENT_DIR, default F:/PI) with the LSP fork's node_modules for the `typebox` types,
// and a global TypeScript (`npm root -g`); override the compiler with PI_TSC. Duration: about two minutes (the guard
// waits past the one-minute earliest resume time twice).
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageDir = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const agentDirEnv = process.env.PI_CODING_AGENT_DIR || "F:/PI";
const extensionsDir = join(agentDirEnv, "extensions");
// TypeScript: PI_TSC, else the standard global npm location (Windows %APPDATA%\npm\node_modules), else `npm root -g` through a shell.
const globalTsc = process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules", "typescript", "bin", "tsc") : undefined;
const TSC = process.env.PI_TSC || (globalTsc && existsSync(globalTsc) ? globalTsc : join(execFileSync("npm", ["root", "-g"], { encoding: "utf-8", shell: true }).trim(), "typescript", "bin", "tsc"));
const testAgentDir = mkdtempSync(join(tmpdir(), "resilience-test-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
process.env.PI_RESILIENCE_GUARD_MARGIN_MS = "300";
process.env.PI_RESILIENCE_RETRY_MS = "200"; // a short steady period scales the ladder and the limit step down
// The compiled module imports `typebox` at runtime: compile next to a node_modules that has it.
const outDir = join(extensionsDir, "pi-lsp-client", ".resilience-test-out");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
// Compile with the extensions tsconfig (its type roots and path mappings) into a directory that can resolve `typebox` at runtime.
const source = join(packageDir, "index.ts");
const driveRoot = resolve(source, "/");
const built = dirname(join(outDir, relative(driveRoot, source)));
const tsconfig = join(outDir, "tsconfig.test.json");
writeFileSync(join(outDir, "package.json"), JSON.stringify({ type: "module" }));
writeFileSync(tsconfig, JSON.stringify({ extends: join(extensionsDir, "tsconfig.json"), compilerOptions: { noEmit: false, outDir, rootDir: driveRoot }, include: [source] }));
try {
	execFileSync(process.execPath, [TSC, "-p", tsconfig], { stdio: ["ignore", "pipe", "pipe"] });
} catch (error) {
	console.error("tsc failed:", String(error.stdout || ""), String(error.stderr || ""));
	process.exit(1);
}
// Node16 emit follows the package type: load ESM directly, CommonJS through createRequire.
const compiledPath = join(built, "index.js");
const compiled = readFileSync(compiledPath, "utf-8");
const isEsm = /^import |^export /m.test(compiled);

const mod = isEsm ? await import(pathToFileURL(compiledPath).href) : createRequire(import.meta.url)(compiledPath).default ?? createRequire(import.meta.url)(compiledPath);
const { lastGoalState, decideResume } = mod;
const assert = (cond, message) => {
	if (!cond) {
		console.error("FAIL:", message);
		process.exit(1);
	}
	console.log("ok:", message);
};

assert(decideResume(null) === "own", "no goal: resilience resumes itself");
assert(decideResume({ status: "active" }) === "yield", "active goal: yield to pi-goal");
assert(decideResume({ status: "usage_limited" }) === "yield", "usage-limited goal: yield to pi-goal");
assert(decideResume({ status: "waiting" }) === "yield", "waiting goal: yield to pi-goal");
assert(decideResume({ status: "complete" }) === "own", "completed goal: resilience resumes itself");
assert(lastGoalState([{ type: "custom", customType: "goal-state", data: { goal: { status: "active", updatedAt: 7 } } }])?.updatedAt === 7, "lastGoalState reads the goal entry");
assert(lastGoalState([{ type: "custom", customType: "goal-state", data: { goal: null } }]) === null, "cleared goal reads as none");
assert(lastGoalState([]) === null, "empty branch reads as none");

const handlers = {};
const tools = {};
const commands = {};
const calls = [];
const announced = [];
const bus = {
	listeners: new Map(),
	on(name, fn) {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
		return () => this.listeners.set(name, (this.listeners.get(name) ?? []).filter((f) => f !== fn));
	},
	emit(name, payload) {
		if (name === "pi-voice/announce") announced.push(payload);
		for (const fn of this.listeners.get(name) ?? []) fn(payload);
	},
};
// a cartographer on the bus: a repository whose path says "steering-root" reports one error, any other is clean
bus.on("pi-cartograph/steering-check", (request) => bus.emit("pi-cartograph/steering-check/result", /steering-root/.test(request.repo) ? { requestId: request.requestId, counts: { errors: 1, warnings: 0 }, violations: [{ severity: "error", kind: "misplaced", file: "TODO.md", message: "markdown at the repository root" }] } : { requestId: request.requestId, counts: { errors: 0, warnings: 0 }, violations: [] }));
const pi = new Proxy({}, {
	get: (_target, key) => {
		if (key === "events") return bus;
		return (...args) => {
			if (key === "on") (handlers[args[0]] ??= []).push(args[1]);
			if (key === "registerCommand") commands[args[0]] = args[1];
			if (key === "registerTool") tools[args[0].name] = args[0];
			if (key === "sendUserMessage" || key === "sendMessage") calls.push([key, args[0]]);
			return undefined;
		};
	},
});
mod.default(pi);
let branch = [];
const ctx = { sessionManager: { getBranch: () => branch }, ui: { notify() {} } };
// The status text names the periods and goes to the log as well: a headless run leaves a readable trace.
const notes = [];
await commands["resilience"].handler("resume", { ui: { notify: (text) => notes.push(String(text)) }, sessionManager: { getBranch: () => branch } });
assert(/повтор без сдачи: лестница .+ затем каждые .+, лимит — каждые .+/.test(notes.at(-1) ?? ""), `status names the periods: ${notes.at(-1)}`);
writeFileSync(join(testAgentDir, "load-issues.json"), JSON.stringify({ ts: new Date().toISOString(), errors: [], warnings: [] }));
// Several handlers may listen to one event (resurrection and self-service reload both sit on agent_settled): fire them all.
const fire = async (name, ...args) => {
	for (const handler of handlers[name] ?? []) await handler(...args);
};
await fire("session_start", {}, ctx);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const stateNow = () => JSON.parse(readFileSync(join(testAgentDir, "resilience.json"), "utf-8"));

// The provider prints the reset time in its own zone (UTC+8); a reset one second from now makes the earliest resume time a minute away.
const pad = (n) => String(n).padStart(2, "0");
const utc8 = new Date(Date.now() + 1000 + 8 * 3600 * 1000);
const resetAt = `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())} ${pad(utc8.getUTCHours())}:${pad(utc8.getUTCMinutes())}:${pad(utc8.getUTCSeconds())}`;
// Case 1: a usage-limited goal owns the loop: no own resume, a guard is set, and it wakes the stuck goal.
await fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: `429: Usage limit reached for 5 hour. Your limit will reset at ${resetAt}` }] }, ctx);
branch = [{ type: "custom", customType: "goal-state", data: { goal: { status: "usage_limited", updatedAt: 42 } } }];
await fire("agent_settled", { aborted: false }, ctx);
let st = stateNow();
assert(!st.pendingResume, "yield: resilience schedules no resume of its own");
assert(st.pendingGuard && st.pendingGuard.updatedAt === 42 && st.pendingGuard.kind === "limit", "yield: a guard is set for the stuck goal");
// The usage hint service: pi-goal reads a reset hint only from the public usage bus (without a service it polls every 15 minutes); resilience answers with the printed time.
ctx.sessionManager.getSessionId = () => "s1";
ctx.model = { provider: "zai", id: "glm-5.4", name: "GLM-5.4" };
const ask = (channel, extra) => new Promise((resolve) => { const h = (bus.listeners.get(channel) ?? [])[0]; assert(typeof h === "function", `${channel} handler registered on the event bus`); h({ session: ctx.sessionManager, sessionId: "s1", respond: (r) => { resolve(r); return true; }, ...extra }); });
const caps = await ask("usage:capabilities:v1", {});
assert(caps?.status === "ready" && caps.supported === true && caps.measurements.join() === "reset-time", "usage hint: capabilities report reset-time support for zai");
const hint = await ask("usage:query:v1", { refresh: true });
const expectedReset = Date.parse(resetAt.replace(" ", "T") + "+08:00");
assert(hint?.status === "ready" && hint.report?.buckets?.[0]?.resetsAt === expectedReset && hint.report.buckets[0].modelKeys.join() === "glm-5.4,GLM-5.4" && hint.expiresAt === expectedReset, `usage hint: the reset time the provider printed (UTC+8), keyed to the current model (${hint?.report?.buckets?.[0]?.resetsAt} vs ${expectedReset})`);
// pi-goal's acceptance rules (its usage-reset.ts), replayed: the live outage of 2026-12-08 polled every 15 minutes because capturedAt was the error's time, earlier than the query
{
	const queryStart = Date.now() - 5;
	const r = hint.report;
	const b = r.buckets[0];
	const accepted = hint.status === "ready" && hint.providerId === "zai" && hint.source === "refresh" && hint.expiresAt > queryStart && r.providerId === "zai" && typeof r.providerName === "string" && r.capturedAt >= queryStart && r.capturedAt <= Date.now() && ["consumer-subscription", "api-key", "project"].includes(r.semantics.kind) && b.modelKeys.includes("glm-5.4") && b.remaining <= 0 && b.resetsAt > queryStart && hint.expiresAt > Date.now();
	assert(accepted, "usage hint: passes pi-goal's acceptance rules — capturedAt not before the query, fresh expiry, scoped to the model, window exhausted, reset in the future");
}
const other = await ask("usage:query:v1", { providerId: "openrouter" });
assert(other?.status === "unavailable" && other.reason === "unsupported", "usage hint: another provider is unsupported, never a wrong hint");
let foreignAnswered = false;
(bus.listeners.get("usage:query:v1") ?? [])[0]({ session: {}, sessionId: "s2", respond: () => { foreignAnswered = true; return true; } });
assert(!foreignAnswered, "usage hint: a request from another session is ignored");
// The earliest sensible resume time is a minute after the error: the guard waits past it, so must the test.
await sleep(62_000);
assert(calls.some((c) => c[0] === "sendUserMessage" && c[1] === "/goal resume"), "guard: the goal that did not move is woken with /goal resume");

// Case 2: the goal moved on (pi-goal resumed it): the guard stays silent.
calls.length = 0;
await fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: read ECONNRESET" }] }, ctx);
branch = [{ type: "custom", customType: "goal-state", data: { goal: { status: "active", updatedAt: 100 } } }];
await fire("agent_settled", { aborted: false }, ctx);
branch = [{ type: "custom", customType: "goal-state", data: { goal: { status: "active", updatedAt: 101 } } }];
await sleep(62_000);
assert(!calls.some((c) => c[0] === "sendUserMessage"), "guard: silent when the goal moved on");

// Case 3: no goal: the existing behaviour, resilience schedules its own resume.
await fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: getaddrinfo ENOTFOUND api.z.ai" }] }, ctx);
branch = [{ type: "custom", customType: "goal-state", data: { goal: null } }];
await fire("agent_settled", { aborted: false }, ctx);
st = stateNow();
assert(st.pendingResume && st.pendingResume.kind === "transient", "no goal: resilience schedules its own resume");
// Case 4: no surrender. Failed turns in a row keep scheduling; after the ladder the steady period repeats and nothing is given up.
calls.length = 0;
branch = [{ type: "custom", customType: "goal-state", data: { goal: null } }];
const transient = () => ({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: read ECONNRESET" }] });
const resumes = () => calls.filter((c) => c[0] === "sendMessage" && c[1]?.customType === "resume");
const waitResumes = async (n) => {
	const until = Date.now() + 6000;
	while (Date.now() < until && resumes().length < n) await sleep(50);
	return resumes().length;
};
let seen = 0;
for (let i = 1; i <= 7; i++) {
	await fire("agent_end", transient(), ctx);
	await fire("agent_settled", { aborted: false }, ctx);
	st = stateNow();
	assert(st.pendingResume && st.pendingResume.attempts === i, `no surrender: attempt ${i} is scheduled (${st.pendingResume?.attempts})`);
	seen = await waitResumes(i);
	assert(seen === i, `no surrender: attempt ${i} fired (${seen} resumes so far)`);
}
assert(!calls.some((c) => c[0] === "sendMessage" && /исчерпано/.test(String(c[1]?.content ?? ""))), "no surrender: nothing is reported as exhausted");
st = stateNow();
assert(st.pendingResume.at - Date.now() <= 1500, `steady period: the next attempt is one steady step away (${st.pendingResume.at - Date.now()} ms)`);

// Case 5: a waiting goal is woken at the steady period until it moves; then the guard clears itself and stays silent.
calls.length = 0;
await fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: getaddrinfo ENOTFOUND api.z.ai" }] }, ctx);
branch = [{ type: "custom", customType: "goal-state", data: { goal: { status: "waiting", updatedAt: 7 } } }];
await fire("agent_settled", { aborted: false }, ctx);
const wakes = () => calls.filter((c) => c[0] === "sendUserMessage" && c[1] === "/goal resume").length;
const waitWakes = async (n) => {
	const until = Date.now() + 8000;
	while (Date.now() < until && wakes() < n) await sleep(50);
	return wakes();
};
assert((await waitWakes(3)) === 3, `periodic guard: three wakes while the goal does not move (${wakes()})`);
branch = [{ type: "custom", customType: "goal-state", data: { goal: { status: "active", updatedAt: 8 } } }];
await sleep(1500);
assert(wakes() === 3 && !stateNow().pendingGuard, `periodic guard: silent and cleared once the goal moved (${wakes()} wakes, guard ${stateNow().pendingGuard ? "kept" : "cleared"})`);
// Queued command: a file in the agent dir is sent as the user's message once the agent settles, once, and is removed.
const queued = join(testAgentDir, "queued-command.txt");
writeFileSync(queued, "/resilience resume");
calls.length = 0;
await fire("agent_settled", { aborted: false }, ctx);
assert(calls.some((c) => c[0] === "sendUserMessage" && c[1] === "/resilience resume") && !existsSync(queued), "queued command: sent after the settle and removed");
calls.length = 0;
await fire("agent_settled", { aborted: false }, ctx);
assert(!calls.some((c) => c[0] === "sendUserMessage"), "queued command: nothing is sent twice");
// The critic gate: goal_complete stays shut without a fresh ok verdict for the plan state.
const { criticGate, criticStamp, parseCritic, goalContext } = mod;
const { resolvePlanPath } = mod;
const ctxTemp = mkdtempSync(join(tmpdir(), "plan-path-"));
mkdirSync(join(ctxTemp, "docs"), { recursive: true });
writeFileSync(join(ctxTemp, "docs", "plan.md"), "# plan");
assert(resolvePlanPath("Execute the plan docs/plan.md", null, ctxTemp) === join(ctxTemp, "docs", "plan.md") && resolvePlanPath("Execute the plan docs/missing.md", null, ctxTemp) === null && resolvePlanPath("Execute the plan _ru_draft/Draft_Qwen4-35B-A3B/PLAN-DRAFT-V3.md", null, ctxTemp) === null && resolvePlanPath("x", "F:/abs/plan.md", ctxTemp) === "F:/abs/plan.md", "plan path: a relative plan in the objective resolves against the session directory when it exists there; a missing one stays null; an absolute one passes");
const NLx = String.fromCharCode(10);
const stamp = criticStamp("/goal do X", "plan text", "head1");
assert(criticGate(null, stamp, true).block && /no critic verdict/.test(criticGate(null, stamp, true).reason), "gate: blocks without a verdict");
assert(criticGate({ stamp: "other", verdict: "ok", findings: [], runs: 1, ts: "" }, stamp, true).block, "gate: a stale verdict does not pass");
const notOk = { stamp, verdict: "not_ok", findings: [{ kind: "overclaim", text: "x" }], runs: 1, ts: "" };
assert(criticGate(notOk, stamp, true).block && !/goal_wait/.test(criticGate(notOk, stamp, true).reason), "gate: not_ok blocks without asking the operator yet");
assert(/goal_wait/.test(criticGate({ ...notOk, runs: 2 }, stamp, true).reason), "gate: a repeated finding asks the operator");
assert(!criticGate({ stamp, verdict: "ok", findings: [], runs: 1, ts: "" }, stamp, true).block, "gate: a fresh ok passes");
const staleMoved = criticGate({ stamp: "other", head: "d28e59e0000000000", verdict: "ok", findings: [], runs: 1, ts: "" }, stamp, true, "e8aa82f0000000000");
assert(/stale/.test(staleMoved.reason) && /d28e59e/.test(staleMoved.reason) && /e8aa82f/.test(staleMoved.reason) && /in a call of its own/.test(staleMoved.reason), "gate: a stale verdict names the HEAD it was given for and the HEAD now, and the order: commit, critic in its own call, goal_complete");
assert(/changed since it/.test(criticGate({ stamp: "other", verdict: "ok", findings: [], runs: 1, ts: "" }, stamp, true, "e8aa82f").reason), "gate: a verdict without a recorded HEAD keeps the generic stale message");
assert(!criticGate(null, stamp, false).block, "gate: the switch disables it");
const parsed = parseCritic("FINDING|overclaim|said 15/15, the table shows 14|fix the table" + NLx + "VERDICT|ok");
assert(parsed.verdict === "not_ok" && parsed.findings.length === 1, "protocol: findings force not_ok even with VERDICT ok");
assert(parseCritic("all good" + NLx + "VERDICT|ok").verdict === "ok", "protocol: plain ok");
assert(parseCritic("could not check H2 live" + NLx + "VERDICT|ok").notes[0] === "could not check H2 live", "protocol: the critic notes pass through");
const noneOk = parseCritic("FINDING|none|both previous findings verified fixed" + NLx + "STEERING|clean" + NLx + "VERDICT|ok");
assert(noneOk.verdict === "ok" && noneOk.findings.length === 0 && noneOk.notes.some((n) => n.startsWith("FINDING|none|")), "protocol: FINDING|none| is a note, not a finding — the ok stands");
const okOk = parseCritic("FINDING|OK|nothing left" + NLx + "VERDICT|ok");
assert(okOk.verdict === "ok" && okOk.findings.length === 0, "protocol: FINDING|ok| is a note too, whatever the case");
const realOk = parseCritic("FINDING|overclaim|the plan says 3" + NLx + "VERDICT|ok");
assert(realOk.verdict === "not_ok" && realOk.findings.length === 1, "protocol: a real finding still turns an ok into a not_ok");
assert(/no FINDING[|] line at all/.test(mod.followUpTask({ planPath: null, objective: "o", repo: "r", log: "l", findings: [], report: "" })), "follow-up task: says not to write a FINDING line when nothing remains");
assert(parseCritic("SONIC|the metric|wc -l test/x.js|43 lines" + NLx + "VERDICT|ok").notes[0].startsWith("SONIC|"), "protocol: the sonic test line passes through as a note");
const { criticTask, CRITIC_TEST_RULES } = mod;
const taskWith = criticTask({ planPath: "F:/x/plan.md", objective: "/goal do X", repo: "F:/x", log: "abc one", report: "done", testResults: "steering.test: 43 ok; split.test: 18 ok" });
assert(/latest test results \(attached by the critic tool; analyse, do not re-run\):\nsteering[.]test: 43 ok/.test(taskWith) && /SONIC\|<claim>\|<how>\|<what it showed>/.test(taskWith) && /do not re-run the suites 1:1/.test(taskWith), "critic task: the attached test results and the rules — analyse, do not re-run, one sonic test");
assert(!/latest test results/.test(criticTask({ planPath: null, objective: "o", repo: "r", log: "l", report: "", testResults: "" })) && /definition of done/.test(criticTask({ planPath: null, objective: "o", repo: "r", log: "l", report: "", testResults: "" })), "critic task: no test results, no block; no plan file, the objective is the definition of done");
const { followUpTask, nextStreak, criticRefusal, CRITIC_STREAK_CAP } = mod;
const fu = followUpTask({ planPath: "F:/x/plan.md", objective: "/goal do X", repo: "F:/x", log: "abc one", findings: [{ kind: "overclaim", text: "the plan says 9" }, { kind: "breaks_docs", text: "lessons teach 4 of 4" }], report: "fixed both" });
assert(/Follow-up review/.test(fu) && /- overclaim: the plan says 9/.test(fu) && /- breaks_docs: lessons teach 4 of 4/.test(fu) && /at most 5 tool calls/.test(fu) && !/do not re-run the suites 1:1/.test(fu), "follow-up task: the previous findings, the small budget, without the full-review rules");
const nv = { stamp: "s", verdict: "not_ok", findings: [], runs: 1, ts: "" };
assert(nextStreak(null, "not_ok") === 1 && nextStreak({ ...nv, streak: 2 }, "not_ok") === 3 && nextStreak({ ...nv, streak: 2 }, "ok") === 0 && nextStreak({ ...nv, verdict: "ok", streak: 0 }, "not_ok") === 1, "critic streak: counts consecutive not_ok, reset by ok");
assert(CRITIC_STREAK_CAP === 3 && criticRefusal({ ...nv, streak: 2 }, false) === null && /3 not_ok verdicts in a row/.test(criticRefusal({ ...nv, streak: 3 }, false) ?? "") && criticRefusal({ ...nv, streak: 3 }, true) === null && criticRefusal({ ...nv, verdict: "ok", streak: 0 }, false) === null, "critic refusal: outside a goal only at three in a row, lifted by an active goal or force");
const fuHeld = followUpTask({ planPath: null, objective: "o", repo: "r", log: "l", findings: [{ kind: "overclaim", text: "x" }], report: "", previousText: "# Critic: not_ok" + NLx + NLx + "- overclaim: x" + NLx + "- critic: held by reading: Y1 — report line 14" + NLx + "- critic: NOT_CHECKED|Y2 live" + NLx + "- steering: F:/x: 0 errors" + NLx + "completed · 8 turns" });
const heldPart = fuHeld.split("Verified and held")[1] ?? "";
assert(/held by reading: Y1 — report line 14/.test(heldPart) && /NOT_CHECKED\|Y2 live/.test(heldPart) && !/steering: F:/.test(heldPart) && /at most 5 tool calls/.test(fuHeld), "follow-up task: the previous run's held list is its memory — held items and not-checked items, nothing else");
const reqFull = mod.criticRequest({ objective: "o", planPath: null, repo: "r" }, "abcdef12-rest", "task", false);
const reqDelta = mod.criticRequest({ objective: "o", planPath: null, repo: "r" }, "abcdef12-rest", "task", true);
assert(reqFull.toolBudget.hard === 20 && reqFull.toolBudget.soft === 10 && reqFull.toolBudget.block === "*" && reqFull.model === undefined && reqFull.agent === "critic" && reqFull.context === "fresh", "critic request: soft 10, hard 20 with every tool blocked at the hard count, the default model");
assert(reqDelta.toolBudget.hard === 6 && reqDelta.toolBudget.soft === 3 && reqDelta.model === "zai/glm-5.3-flash", "critic follow-up request: soft 3, hard 6, on the cheap model");
branch = [{ type: "message", message: { role: "user", content: "please continue" } }, { type: "message", message: { role: "user", content: "/goal Execute the plan F:/x/plan.md to 3/3" } }];
const gc = goalContext(branch);
assert(gc.planPath === "F:/x/plan.md" && gc.objective.startsWith("/goal"), "goal context: the objective and its plan from the last /goal message");
branch = [{ type: "message", message: { role: "user", content: "Goal mode is active. Complete this goal fully:" + NLx + NLx + "<goal_objective>" + NLx + "Execute the plan F:/y/plan.md to 4/4: one task per turn." + NLx + "</goal_objective>" + NLx + "The goal_id below is only the stale-turn guard." } }, { type: "message", message: { role: "user", content: "Continue the active /goal until it is complete." } }];
const gw = goalContext(branch);
assert(gw.planPath === "F:/y/plan.md" && gw.objective.startsWith("Execute the plan"), "goal context: the objective inside the pi-goal wrapper, continuations skipped");
const toolCallHandlers = handlers["tool_call"] ?? [];
assert(toolCallHandlers.length === 1, "gate: one tool_call handler registered");
const gateCtx = { sessionManager: { getBranch: () => branch }, cwd: "F:/Projects/test", ui: { notify() {} } };
const blocked = await toolCallHandlers[0]({ toolName: "goal_complete", input: {} }, gateCtx);
assert(blocked && blocked.block && /critic/.test(blocked.reason), `gate wiring: goal_complete blocked (${blocked ? blocked.reason.slice(0, 70) : "not blocked"})`);
assert((await toolCallHandlers[0]({ toolName: "read", input: {} }, gateCtx)) === undefined, "gate wiring: other tools are not touched");
// the steering part of the completion gate: the critic's verdict must carry a clean steering_check
const { commitGateDecision, verdictSteeringGate } = mod;
const okStamp = criticStamp(goalContext(branch).objective, null, null);
writeFileSync(join(testAgentDir, "critic-verdict.json"), JSON.stringify({ stamp: okStamp, verdict: "ok", findings: [], runs: 1, ts: new Date().toISOString() }));
const noSteering = await toolCallHandlers[0]({ toolName: "goal_complete", input: {} }, gateCtx);
assert(noSteering?.block === true && /no steering check is recorded/.test(noSteering.reason), "gate wiring: an ok verdict without a steering record does not pass goal_complete");
writeFileSync(join(testAgentDir, "critic-verdict.json"), JSON.stringify({ stamp: okStamp, verdict: "ok", findings: [], runs: 1, ts: new Date().toISOString(), steering: [{ repo: "F:/x", errors: 2, warnings: 0 }] }));
const dirtySteering = await toolCallHandlers[0]({ toolName: "goal_complete", input: {} }, gateCtx);
assert(dirtySteering?.block === true && /steering_check is not clean: F:\/x: 2 errors/.test(dirtySteering.reason), "gate wiring: a recorded steering error blocks goal_complete after the critic said ok");
assert(announced.some((a) => a.kind === "block" && /Запор на завершение/.test(a.text) && /2 errors/.test(a.text)), "announcement: the completion gate is heard over the voice bus");
assert(verdictSteeringGate({ stamp: okStamp, verdict: "ok", findings: [], runs: 1, ts: "", steering: [{ repo: "a", errors: -1, warnings: -1, unavailable: true }] }, true).block && /unavailable/.test(verdictSteeringGate({ stamp: okStamp, verdict: "ok", findings: [], runs: 1, ts: "", steering: [{ repo: "a", errors: -1, warnings: -1, unavailable: true }] }, true).reason), "gate wiring: a verdict recorded while steering_check was unavailable says so");
writeFileSync(join(testAgentDir, "critic-verdict.json"), JSON.stringify({ stamp: okStamp, verdict: "ok", findings: [], runs: 1, ts: new Date().toISOString(), steering: [{ repo: "F:/x", errors: 0, warnings: 1 }] }));
assert((await toolCallHandlers[0]({ toolName: "goal_complete", input: {} }, gateCtx)) === undefined, "gate wiring: a fresh ok with a clean steering record lets goal_complete through");
assert((await toolCallHandlers[0]({ toolName: "read", input: {} }, gateCtx)) === undefined, "gate wiring: other tools are not touched");
branch = [...branch, { type: "message", message: { role: "user", content: "/goal a different objective" } }];
assert((await toolCallHandlers[0]({ toolName: "goal_complete", input: {} }, gateCtx))?.block === true, "gate wiring: a changed objective makes the verdict stale");
// the commit gate: `git commit` in a directory with a steering root asks steering_check over the bus
const dirty = { repo: "F:/r", errors: 2, warnings: 1, violations: [{ kind: "misplaced", file: "TODO.md", message: "markdown at the repository root" }, { kind: "orphan", file: "docs/x.md", message: "no document links to this file" }] };
assert(!commitGateDecision("git commit -m x", false, dirty, true).block, "commit gate: silent without a steering root");
const decision = commitGateDecision("git add -A && git commit -m x", true, dirty, true);
assert(decision.block && /2 errors in F:\/r/.test(decision.reason) && /misplaced: TODO\.md/.test(decision.reason) && /orphan: docs\/x\.md/.test(decision.reason) && /allow/.test(decision.reason) && /steering-allow/.test(decision.reason), `commit gate: blocks with the violations and both ways out (${decision.reason.split(NLx)[0]})`);
assert(!commitGateDecision('git commit -m "x [steering-allow: pilot cleanup]"', true, dirty, true).block, "commit gate: the tag allows the commit");
assert(!commitGateDecision("git commit -m x", true, null, true).block, "commit gate: never blocks when the check is unavailable");
assert(!commitGateDecision("git commit -m x", true, { ...dirty, errors: 0, violations: [] }, true).block, "commit gate: clean passes");
assert(!commitGateDecision("git commit -m x", true, dirty, false).block, "commit gate: the switch disables it");
assert(!commitGateDecision("ls -la", true, dirty, true).block && !commitGateDecision(undefined, true, dirty, true).block && !commitGateDecision("echo git commit", false, dirty, true).block, "commit gate: other commands untouched");
const rootRepo = mkdtempSync(join(tmpdir(), "steering-root-"));
mkdirSync(join(rootRepo, ".pi", "steering"), { recursive: true });
writeFileSync(join(rootRepo, ".pi", "steering", "product.md"), "---\npurpose: x\n---\n# P\n");
const plain = mkdtempSync(join(tmpdir(), "plain-repo-"));
const commitCtx = (cwd) => ({ sessionManager: { getBranch: () => branch }, cwd, ui: { notify() {} } });
const blockedCommit = await toolCallHandlers[0]({ toolName: "bash", input: { command: "git add -A && git commit -m x" } }, commitCtx(rootRepo));
assert(blockedCommit?.block === true && /misplaced: TODO\.md/.test(blockedCommit.reason), `commit gate wiring: a commit in a repository with a steering root and an error is blocked (${blockedCommit.reason.split(NLx)[0]})`);
assert(announced.some((a) => a.kind === "block" && /Запор на коммит/.test(a.text) && /misplaced: TODO\.md/.test(a.text)), "announcement: the commit gate is heard over the voice bus with the violation named");
assert((await toolCallHandlers[0]({ toolName: "bash", input: { command: 'git commit -m "x [steering-allow: pilot cleanup]"' } }, commitCtx(rootRepo))) === undefined, "commit gate wiring: the tag lets the commit through");
assert((await toolCallHandlers[0]({ toolName: "bash", input: { command: "git commit -m x" } }, commitCtx(plain))) === undefined, "commit gate wiring: no steering root, no gate");
assert((await toolCallHandlers[0]({ toolName: "bash", input: { command: `git -C "${rootRepo}" commit -m x` } }, commitCtx(plain)))?.block === true, "commit gate wiring: git -C is honoured");
assert((await toolCallHandlers[0]({ toolName: "bash", input: { command: "ls" } }, commitCtx(rootRepo))) === undefined, "commit gate wiring: other bash commands untouched");
// the forms an agent really types: cd into the repository, MSYS paths, single quotes, spaces in the path
const { commitDirectory } = mod;
const drive = rootRepo.slice(0, 1).toLowerCase();
const msysRoot = "/" + drive + rootRepo.slice(2).replace(/\\/g, "/");
assert(commitDirectory(`cd '${msysRoot}' && git add -A && git commit -m x`, "F:/Projects/test") === resolve(rootRepo), `commit directory: the last cd before git commit, MSYS form and single quotes (${msysRoot})`);
assert(commitDirectory('cd "F:/elsewhere" && cd "' + rootRepo.replace(/\\/g, "/") + '" && git commit -m x', "F:/Projects/test") === resolve(rootRepo), "commit directory: the last of several cd commands wins");
assert(commitDirectory(`git -C '${msysRoot}' commit -m x`, "F:/Projects/test") === resolve(rootRepo), "commit directory: git -C with single quotes and an MSYS path");
assert(commitDirectory("git commit -m x", "F:/Projects/test") === "F:/Projects/test".replace(/\\/g, "\\\\"), "commit directory: no cd and no -C means the session's directory");
const viaCd = await toolCallHandlers[0]({ toolName: "bash", input: { command: `cd '${msysRoot}' && git add -A && git commit -m x` } }, commitCtx(plain));
assert(viaCd?.block === true, "commit gate wiring: `cd <repo> && git commit` from another directory is caught");
// one bash call may commit in several repositories: each `git … commit` is placed in its own directory, the one with a steering root is checked
const { commitDirectories } = mod;
const multiCommand = `cd /f/Projects/other && git add -A && git commit -q -m a; cd '${msysRoot}' && git add -A && git commit -q -m b`;
const multi = commitDirectories(multiCommand, "F:/Projects/test");
assert(multi.length === 2 && multi[1] === resolve(rootRepo) && /other$/.test(multi[0]), `commit directories: one command, two commits, two directories (${multi.join(" | ")})`);
assert((await toolCallHandlers[0]({ toolName: "bash", input: { command: multiCommand } }, commitCtx(plain)))?.block === true, "commit gate wiring: a command that commits in two repositories is checked in the one with a steering root");
// what the critic's voice says and what is filed from its findings
const { gateSpeech, verdictSpeech, criticDraftLines, appendCriticDraft } = mod;
const spoken = verdictSpeech("# Critic: not_ok" + NLx + NLx + "- stale_evidence: the plan says 0.2.0, the package is 0.2.1" + NLx + "- steering: F:/x: 0 errors, 9 warnings" + NLx + "- critic: NOT_CHECKED tests" + NLx + "" + NLx + "completed · 8 turns");
assert(/^Критик: вердикт — not_ok[.] Замечания: stale_evidence: the plan says 0[.]2[.]0/.test(spoken) && /Раскладка: F:\/x: 0 errors/.test(spoken) && !/NOT_CHECKED/.test(spoken), `verdict speech: the verdict, the findings, the steering record — not the critic's own notes (${spoken.slice(0, 90)})`);
const okSpoken = verdictSpeech("# Critic: ok" + NLx + NLx + "- ok: the critic approved this plan state");
assert(/вердикт — ok[.] Замечаний нет[.]/.test(okSpoken), "verdict speech: ok without findings says so");
assert(/Запор на коммит сработал[.]/.test(gateSpeech("commit", "resilience: this commit is blocked — steering_check reports 1 error:" + NLx + "- misplaced: TODO.md — at the root" + NLx + "Two ways out, both explicit: ...")) && !/Two ways out/.test(gateSpeech("commit", "resilience: x" + NLx + "Two ways out, both explicit: ...")), "gate speech: the lead and the violations, without the agent-facing instructions");
const draftRepo = mkdtempSync(join(tmpdir(), "critic-draft-"));
const lines = criticDraftLines([{ kind: "stale_evidence", text: "the plan says 0.2.0" }], "plan-2026-12-07.md", "2026-12-07");
const draftFile = appendCriticDraft(draftRepo, lines);
let draftText = readFileSync(draftFile, "utf-8");
assert(/## Drafts from the critic[\s\S]*- 2026-12-07 plan-2026-12-07[.]md: stale_evidence — the plan says 0[.]2[.]0/.test(draftText) && draftText.startsWith("# Уроки"), "critic draft: a lessons file with the draft heading and the dated finding");
appendCriticDraft(draftRepo, criticDraftLines([{ kind: "overclaim", text: "another" }], "plan-2026-12-07.md", "2026-12-07"));
draftText = readFileSync(draftFile, "utf-8");
assert(draftText.split("## Drafts from the critic").length === 2 && /overclaim — another/.test(draftText), "critic draft: a second verdict appends under the same heading");
assert(appendCriticDraft(draftRepo, []) === null, "critic draft: no findings, nothing written");
rmSync(draftRepo, { recursive: true, force: true });
rmSync(rootRepo, { recursive: true, force: true });
rmSync(plain, { recursive: true, force: true });

// The watch tool through its registered handler: `until` and `message` are required and enforced, not only documented
{
	const watch = tools.watch;
	assert(typeof watch?.execute === "function", "watch tool registered");
	ctx.cwd = testAgentDir;
	const run = (input) => watch.execute("call", input, undefined, undefined, ctx);
	const noUntil = await run({ action: "add", log: "train.log", grep: "DONE", message: "chain" });
	assert(noUntil.isError === true && /нужен until/.test(noUntil.content[0].text), "watch add: without until refused");
	const pastUntil = await run({ action: "add", log: "train.log", grep: "DONE", until: "2020-01-01T00:00:00Z", message: "chain" });
	assert(pastUntil.isError === true && /until в будущем/.test(pastUntil.content[0].text), "watch add: a past until refused");
	const noMessage = await run({ action: "add", file: "DONE", until: "+10m" });
	assert(noMessage.isError === true && /нужно message/.test(noMessage.content[0].text), "watch add: without message refused");
	const noGrep = await run({ action: "add", log: "train.log", until: "+10m", message: "chain" });
	assert(noGrep.isError === true && /log требует grep или pid/.test(noGrep.content[0].text), "watch add: a log without grep or pid refused");
	const ok = await run({ action: "add", log: "train.log", grep: "DONE", until: "+10m", message: "chain", stall: 5 });
	assert(!ok.isError && /зарегистрирован/.test(ok.content[0].text) && JSON.parse(readFileSync(join(testAgentDir, "watches.json"), "utf-8")).some((w) => w.session === "s1" && w.stallMin === 5), "watch add: a complete contract is registered for this session with its stall");
	const listed = await run({ action: "list" });
	assert(!listed.isError && /зарегистрирован|w1/.test(listed.content[0].text) === false || /всего записей: 1/.test(listed.content[0].text), "watch list: the session's watch is listed");
	rmSync(join(testAgentDir, "watches.json"), { force: true });
}

// The watch gate through the registered tool_call handler: a detached launch without a watch of this session is blocked; a registered watch or the tag lets it through
{
	const toolCall = handlers.tool_call?.[0];
	assert(typeof toolCall === "function", "tool_call handler registered");
	const before = calls.length;
	const blocked = await toolCall({ toolName: "bash", input: { command: "start /b train.exe > train.log" } }, ctx);
	assert(blocked?.block === true && /без сторожа/.test(blocked.reason) && announced.some((a) => /Запор на запуск без сторожа/.test(a.text)), "watch gate: a detached launch is blocked and announced");
	writeFileSync(join(testAgentDir, "watches.json"), JSON.stringify([{ id: "w1", session: "s1", cwd: testAgentDir, addedAt: Date.now(), log: "train.log", grep: "DONE|FAIL", until: Date.now() + 60_000, stallMin: 30, message: "chain", state: "armed" }]), "utf-8");
	assert(!(await toolCall({ toolName: "bash", input: { command: "start /b train.exe > train.log" } }, ctx))?.block, "watch gate: an armed watch of this session lets the launch through");
	rmSync(join(testAgentDir, "watches.json"), { force: true });
	assert(!(await toolCall({ toolName: "bash", input: { command: "start /b dump.exe # [watch-allow: cheap dump]" } }, ctx))?.block, "watch gate: the exception tag lets it through");
	assert(!(await toolCall({ toolName: "bash", input: { command: "npm start" } }, ctx))?.block, "watch gate: an attached command passes");
	assert(calls.length === before, "watch gate: nothing is sent while gating");
}

// Shutdown cleans the session-scoped timers (the reload crash of 2026-12-11 23:47Z: a guard left by the pre-reload instance fired, read a stale ctx, took pi down)
{
	// Case A: the old instance's context goes stale while its guard is still armed and no shutdown reached it: the timer that fires
	// reads the branch through the guard, logs and stops; nothing is sent and the process stays up.
	calls.length = 0;
	await fire("agent_end", transient(), ctx);
	branch = [{ type: "custom", customType: "goal-state", data: { goal: { status: "usage_limited", updatedAt: 200 } } }];
	await fire("agent_settled", { aborted: false }, ctx);
	assert(stateNow().pendingGuard?.updatedAt === 200, "stale ctx: the guard is armed");
	const liveGetBranch = ctx.sessionManager.getBranch;
	ctx.sessionManager.getBranch = () => { throw new Error("This extension ctx is stale after session replacement or reload."); };
	await sleep(1500);
	ctx.sessionManager.getBranch = liveGetBranch;
	assert(!calls.some((c) => c[0] === "sendUserMessage"), "stale ctx: a timer that fires on a stale context sends no /goal resume");
	assert(/этот экземпляр|this instance stops|the session context is gone/.test(readFileSync(join(testAgentDir, "resilience.log"), "utf-8")), "stale ctx: the stop is logged");
	// Case B: `session_shutdown` (reload, switch, fork) cancels the timers: armed right before, nothing fires after it.
	await fire("agent_end", transient(), ctx);
	await fire("agent_settled", { aborted: false }, ctx);
	assert(stateNow().pendingGuard, "shutdown: the guard is re-armed");
	await fire("session_shutdown", { reason: "reload" }, ctx);
	ctx.sessionManager.getBranch = () => { throw new Error("This extension ctx is stale after session replacement or reload."); };
	calls.length = 0;
	await sleep(1500);
	ctx.sessionManager.getBranch = liveGetBranch;
	assert(!calls.some((c) => c[0] === "sendUserMessage" || c[0] === "sendMessage"), "shutdown: the guard and the resume of the old instance are cancelled");
}

console.log(`elapsed ${Math.round((Date.now() - started) / 1000)} s`);
console.log("resilience.log:", readFileSync(join(testAgentDir, "resilience.log"), "utf-8").trim().split("\n").map((l) => l.slice(24)).join(" | "));
rmSync(outDir, { recursive: true, force: true });
process.exit(0);
