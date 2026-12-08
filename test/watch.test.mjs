// The watch service against real sources: five wake reasons, one wake per watch, session scoping, re-arm after a
// simulated crash. Compiles index.ts (and watch.ts through it) with the extensions tsconfig, like goal-guard.test.mjs.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, closeSync, statSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageDir = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const extensionsDir = join(process.env.PI_CODING_AGENT_DIR || "F:/PI", "extensions");
const globalTsc = process.env.APPDATA ? join(process.env.APPDATA, "npm", "node_modules", "typescript", "bin", "tsc") : undefined;
const TSC = process.env.PI_TSC || (globalTsc && existsSync(globalTsc) ? globalTsc : join(execFileSync("npm", ["root", "-g"], { encoding: "utf-8", shell: true }).trim(), "typescript", "bin", "tsc"));
const outDir = join(extensionsDir, "pi-lsp-client", ".resilience-watch-test-out");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const source = join(packageDir, "index.ts");
const driveRoot = resolve(source, "/");
const tsconfig = join(outDir, "tsconfig.test.json");
writeFileSync(join(outDir, "package.json"), JSON.stringify({ type: "module" }));
writeFileSync(tsconfig, JSON.stringify({ extends: join(extensionsDir, "tsconfig.json"), compilerOptions: { noEmit: false, outDir, rootDir: driveRoot }, include: [source] }));
execFileSync(process.execPath, [TSC, "-p", tsconfig], { stdio: ["ignore", "pipe", "pipe"] });
const built = join(dirname(join(outDir, relative(driveRoot, source))), "watch.js");
const mod = await import(pathToFileURL(built).href);
const { createWatchService, evaluate, parseUntil, wakeMessage, detachedLaunch, watchGateDecision, silentCalls, registerBackgroundWork, BACKGROUND_WORK_KEY } = mod;

let passed = 0;
const assert = (cond, message) => {
	if (!cond) { console.error("FAIL:", message); process.exit(1); }
	passed++;
	console.log("ok:", message);
};
const dir = mkdtempSync(join(tmpdir(), "watch-test-"));
const readTailOf = (p, bytes) => { const fd = openSync(p, "r"); try { const size = statSync(p).size; const start = Math.max(0, size - bytes); const buf = Buffer.alloc(size - start); readSync(fd, buf, 0, buf.length, start); return buf.toString("utf-8"); } finally { closeSync(fd); } };
const file = join(dir, "watches.json");
const log = join(dir, "train.log");
const now0 = Date.parse("2026-12-08T13:47:00Z");

// parseUntil: ISO, HH:MM tomorrow when past, relative, garbage
assert(parseUntil("2026-12-09T10:00:00Z", now0) === Date.parse("2026-12-09T10:00:00Z"), "parseUntil: ISO");
assert((parseUntil("02:00", now0) ?? 0) > now0 && (parseUntil("18:00", now0) ?? 0) > now0, "parseUntil: HH:MM is never in the past");
assert(parseUntil("+90m", now0) === now0 + 90 * 60_000 && parseUntil("+2h", now0) === now0 + 2 * 3_600_000, "parseUntil: +90m and +2h");
assert(parseUntil("soon", now0) === null && parseUntil("", now0) === null, "parseUntil: garbage and empty are null");

// evaluate with a mock filesystem: event, file, pid, stall, deadline; the facts
const mem = { files: new Map(), pids: new Set() };
const fs = {
	exists: (p) => mem.files.has(p),
	size: (p) => mem.files.get(p)?.size ?? null,
	mtime: (p) => mem.files.get(p)?.mtime ?? null,
	tail: (p) => mem.files.get(p)?.text ?? "",
	pidAlive: (pid) => mem.pids.has(pid),
};
const base = { id: "w1", session: "s1", cwd: dir, addedAt: now0 - 60_000, log: "train.log", grep: "DONE|FAIL|Traceback", until: now0 + 3_600_000, stallMin: 30, message: "continue", state: "armed", sizeAtAdd: 0 };
assert(evaluate(base, now0, fs) === null, "evaluate: a missing log and a live deadline fire nothing");
mem.files.set(resolve(dir, "train.log"), { size: 300, mtime: now0 - 1000, text: "step 3\nloss 0.42\n" });
assert(evaluate(base, now0, fs) === null, "evaluate: a growing log without a marker fires nothing");
mem.files.set(resolve(dir, "train.log"), { size: 400, mtime: now0 - 500, text: "step 4\nFAIL: OOM at step 4\n" });
const hit = evaluate(base, now0, fs);
assert(hit?.reason === "event" && hit.facts[0].includes("FAIL: OOM") && hit.facts.some((f) => f.includes("+400 байт")) && hit.facts.some((f) => f.includes("последняя строка: FAIL: OOM")), "evaluate: a marker line fires the event with the matched line, the bytes and the last line");
mem.files.set(resolve(dir, "train.log"), { size: 400, mtime: now0 - 31 * 60_000, text: "step 4\n" });
assert(evaluate(base, now0, fs)?.reason === "stall", "evaluate: a log silent past the stall minutes fires the stall");
assert(evaluate({ ...base, until: now0 }, now0, fs)?.reason === "stall", "evaluate: the stall is reported before the deadline when both hold");
mem.files.set(resolve(dir, "train.log"), { size: 400, mtime: now0 - 1000, text: "step 4\n" });
assert(evaluate({ ...base, until: now0 - 1 }, now0, fs)?.reason === "deadline", "evaluate: the deadline fires when nothing else did");
assert(evaluate({ ...base, log: undefined, grep: undefined, file: "DONE" }, now0, fs) === null, "evaluate: a marker file not yet there fires nothing");
mem.files.set(resolve(dir, "DONE"), { size: 0, mtime: now0, text: "" });
assert(evaluate({ ...base, log: undefined, grep: undefined, file: "DONE" }, now0, fs)?.reason === "event", "evaluate: the marker file appearing is the event");
mem.pids.add(4242);
assert(evaluate({ ...base, log: undefined, grep: undefined, pid: 4242, file: undefined }, now0, fs) === null, "evaluate: a live PID fires nothing");
mem.pids.delete(4242);
assert(evaluate({ ...base, log: undefined, grep: undefined, pid: 4242, file: undefined }, now0, fs)?.reason === "event", "evaluate: the PID exiting is the event");
const msg = wakeMessage([hit], now0);
assert(/Сторож `w1` сработал — событие/.test(msg) && msg.includes("Зарегистрировано: continue") && /Задача:/.test(msg) && msg.includes("watch extend"), "wakeMessage: the reason, the facts, the registered instruction and the task");

// the service against real files and processes: one wake per watch, scoping, cancel, extend, re-arm after a crash
const wakes = [];
const mk = (session, pollMs = 300) => createWatchService({ file, session: () => session, cwd: () => dir, pollMs, onWake: (text, firings) => wakes.push({ text, ids: firings.map((f) => f.watch.id), reasons: firings.map((f) => f.reason) }), onLog: () => {} });
const svc = mk("sess-A");
const w1 = svc.add({ log: "train.log", grep: "DONE|FAIL", until: Date.now() + 60_000, message: "chain 1: read the log and continue" });
assert(w1.id === "w1" && w1.state === "armed" && w1.stallMin === 30, "add: an armed watch with the default stall");
const other = mk("sess-B");
other.add({ file: "marker-B", until: Date.now() + 60_000, message: "not this session's business" });
writeFileSync(log, "step 1\n");
svc.start(); other.start();
const t0 = Date.now();
// source 1: a detached process writes FAIL to the log after a second
spawn(process.execPath, ["-e", `setTimeout(() => require('fs').appendFileSync(${JSON.stringify(log)}, 'FAIL: OOM\\n'), 1000)`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
await new Promise((r) => setTimeout(r, 2500));
svc.tick();
const first = wakes.find((w) => w.ids.includes("w1"));
assert(first && first.reasons[0] === "event" && first.text.includes("FAIL: OOM") && Date.now() - t0 < 60_000, `source 1, a marker line written by a detached process: woken in ${((Date.now() - t0) / 1000).toFixed(1)} s with the line`);
svc.tick();
assert(!wakes.find((w) => w.ids.includes("w1") && w !== first), "one wake per watch: the fired watch stays fired");
assert(!wakes.some((w) => w.ids.includes("w2")), "session scoping: the other session's watch is not evaluated by this service");
other.tick();
assert(!wakes.some((w) => w.ids.includes("w2")), "session scoping: no marker, no wake for the other session either");
svc.stop(); other.stop();
// source 2: a marker file appearing
writeFileSync(join(dir, "marker-A"), "");
const w3 = svc.add({ file: "marker-A", until: Date.now() + 60_000, message: "marker" });
svc.tick();
assert(wakes.some((w) => w.ids.includes(w3.id) && w.reasons[0] === "event"), "source 2, the marker file: woken on the next tick");
// source 3: a PID exiting
const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 800)"], { stdio: "ignore", windowsHide: true });
const w4 = svc.add({ pid: child.pid, until: Date.now() + 60_000, message: "pid" });
await new Promise((r) => setTimeout(r, 1500));
svc.tick();
assert(wakes.some((w) => w.ids.includes(w4.id) && w.reasons[0] === "event" && w.text.includes("завершился")), "source 3, the PID exit: woken with the fact");
// source 4: the stall — a log whose mtime is 40 minutes old
const stale = join(dir, "stale.log");
writeFileSync(stale, "epoch 12\n");
const old = new Date(Date.now() - 40 * 60_000);
utimesSync(stale, old, old);
const w5 = svc.add({ log: "stale.log", grep: "DONE", until: Date.now() + 60_000, message: "stale" });
svc.tick();
const stall = wakes.find((w) => w.ids.includes(w5.id));
assert(stall && stall.reasons[0] === "stall" && /тишина/.test(stall.text) && /молчит 4\d\.\d мин/.test(stall.text), "source 4, a log silent for 40 minutes: the stall wake carries the minutes");
// source 5: the deadline, then extend re-arms
const w6 = svc.add({ log: "never-written.log", grep: "DONE", until: Date.now() + 400, message: "deadline" });
await new Promise((r) => setTimeout(r, 600));
svc.tick();
assert(wakes.some((w) => w.ids.includes(w6.id) && w.reasons[0] === "deadline"), "source 5, the deadline: woken although nothing happened");
const ext = svc.extend(w6.id, Date.now() + 60_000);
assert(ext?.state === "armed" && svc.tick().length === 0, "extend: a deadline-fired watch is armed again and stays quiet");
svc.cancel(w6.id);
assert(svc.list().find((w) => w.id === w6.id)?.state === "cancelled" && svc.cancel("nope") === null, "cancel: marks the watch, refuses an unknown id");
// re-arm after a simulated crash: the registry is the file; a new service of the same session picks the watch up
const w7 = svc.add({ file: "marker-late", until: Date.now() + 60_000, message: "after the crash" });
svc.stop(); // the crash
const reopened = mk("sess-A");
writeFileSync(join(dir, "marker-late"), "");
reopened.tick();
assert(wakes.some((w) => w.ids.includes(w7.id) && w.text.includes("after the crash")), "a reopened session of the same id is woken by a watch registered before the crash");
// kill is opt-in: a watch without it never terminates anything
let killed = null;
const killer = createWatchService({ file: join(dir, "watches-kill.json"), session: () => "k", cwd: () => dir, pollMs: 1000, onWake: () => {}, kill: (pid) => { killed = pid; } });
const aliveA = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 8000)"], { stdio: "ignore", windowsHide: true });
const aliveB = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 8000)"], { stdio: "ignore", windowsHide: true });
const k1 = killer.add({ pid: aliveA.pid, until: Date.now() + 300, message: "x" });
const k2 = killer.add({ pid: aliveB.pid, until: Date.now() + 300, message: "y", kill: true });
await new Promise((r) => setTimeout(r, 600));
killer.tick();
assert(killed === aliveB.pid, "kill: only a watch that asked for it terminates its PID, at the deadline");

// firings of one poll tick join one wake
{
	const jw = [];
	const js = createWatchService({ file: join(dir, "watches-join.json"), session: () => "sess-J", cwd: () => dir, pollMs: 1000, onWake: (text, firings) => jw.push({ text, n: firings.length }), onLog: () => {} });
	writeFileSync(join(dir, "join-a.log"), "step\n");
	const ja = js.add({ log: "join-a.log", grep: "DONE", until: Date.now() + 60_000, message: "a" });
	const jb = js.add({ file: "join-b.marker", until: Date.now() + 60_000, message: "b" });
	js.tick();
	assert(jw.length === 0, "join: nothing fired, nothing sent");
	appendFileSync(join(dir, "join-a.log"), "DONE\n");
	writeFileSync(join(dir, "join-b.marker"), "");
	js.tick();
	assert(jw.length === 1 && jw[0].n === 2 && jw[0].text.includes(ja.id) && jw[0].text.includes(jb.id), "join: two watches firing in one tick wake once, both named");
}

// a marker left by an earlier run of the chain (before the registration) never fires; only new lines do
{
	const stale = join(dir, "stale-marker.log");
	writeFileSync(stale, "01:04:38 W25_FAIL: GPU не в паспорте\n");
	const sw = [];
	const ss = createWatchService({ file: join(dir, "watches-stale.json"), session: () => "sess-S", cwd: () => dir, pollMs: 1000, onWake: (text, firings) => sw.push({ text, n: firings.length }), onLog: () => {} });
	const s1 = ss.add({ log: "stale-marker.log", grep: "W25_DONE|W25_FAIL", until: Date.now() + 60_000, message: "stale" });
	ss.tick();
	assert(sw.length === 0 && ss.list().find((w) => w.id === s1.id)?.state === "armed", "stale marker: a FAIL line written before the registration does not fire");
	writeFileSync(stale, "01:04:38 W25_FAIL: GPU не в паспорте\n01:30:00 run 1/8 started\n");
	ss.tick();
	assert(sw.length === 0, "stale marker: progress lines after the registration do not fire either");
	appendFileSync(stale, "01:40:00 W25_DONE\n");
	ss.tick();
	assert(sw.length === 1 && sw[0].text.includes("W25_DONE") && !sw[0].text.includes("01:04:38"), "stale marker: a new marker fires with only the new line named");
	// a rewritten file (smaller than at registration) counts as all new
	const rw = [];
	const rs = createWatchService({ file: join(dir, "watches-rewritten.json"), session: () => "sess-R", cwd: () => dir, pollMs: 1000, onWake: (text) => rw.push(text), onLog: () => {} });
	const long = join(dir, "rewritten.log");
	writeFileSync(long, "x".repeat(500) + "\n");
	rs.add({ log: "rewritten.log", grep: "W25_FAIL", until: Date.now() + 60_000, message: "r" });
	writeFileSync(long, "W25_FAIL: truncated and rewritten\n");
	rs.tick();
	assert(rw.length === 1, "stale marker: a file rewritten smaller than at registration is read as all new");
}

// a cancel that lands while the tick evaluates is not overwritten: the cancelled watch does not fire
{
	const race = join(dir, "race.log");
	writeFileSync(race, "step\n");
	const rw = [];
	const hook = { ...{ exists: (p) => existsSync(p), size: (p) => statSync(p).size, mtime: (p) => statSync(p).mtimeMs, pidAlive: () => true }, tail: (p, bytes) => readTailOf(p, bytes) };
	const rs = createWatchService({ file: join(dir, "watches-race.json"), session: () => "sess-RACE", cwd: () => dir, pollMs: 1000, fs: hook, onWake: (text) => rw.push(text), onLog: () => {} });
	const r1 = rs.add({ log: "race.log", grep: "DONE", until: Date.now() + 60_000, message: "r" });
	appendFileSync(race, "DONE\n");
	// the cancel happens inside the evaluation, between the tick's read and its write
	hook.tail = (p, bytes) => { rs.cancel(r1.id); return readTailOf(p, bytes); };
	const applied = rs.tick();
	const after = rs.list().find((w) => w.id === r1.id);
	assert(applied.length === 0 && rw.length === 0 && after?.state === "cancelled", "race: a cancel during the tick wins — nothing fires, the registry keeps cancelled");
	hook.tail = (p, bytes) => readTailOf(p, bytes);
	const r2 = rs.add({ log: "race.log", grep: "DONE", until: Date.now() + 60_000, message: "r2" });
	appendFileSync(race, "DONE again\n");
	hook.tail = (p, bytes) => { rs.extend(r2.id, Date.now() + 60_000); return readTailOf(p, bytes); };
	assert(rs.tick().length === 1, "race: an extend during the tick does not suppress an event firing");
	hook.tail = (p, bytes) => readTailOf(p, bytes);
}

// the gate on detached launches: the command classes, the armed watch, the tag, the switch
const detached = ["Start-Job -ScriptBlock { dump }", "setsid python dump.py &", "wmic process call create \"python dump.py\"", "start /b train.exe", 'start "" app.exe', "cmd /c start /min x.bat", "python train.py &", "nohup python dump.py > dump.log 2>&1 &", "Start-Process -FilePath trainer.ps1", "schtasks /create /tn t /tr x", "node -e \"spawn('x', { detached: true }).unref()\"", "python dump.py &  # [watch-allow: cheap dump]"];
const attached = ["git commit -m \"watch W3: AGENTS.md line and work-system rule for chains that outlive the turn, lessons\"", "git log --oneline | grep detached", "npm start", "npm start dev", "python train.py && echo done", "cd /f/x && ls", "echo started", "tasklist | findstr train", "git status", "python train.py"];
assert(detached.every(detachedLaunch) && !attached.some(detachedLaunch), "detachedLaunch: the twelve detached forms yes, the ten attached ones no");
const g1 = watchGateDecision("start /b train.exe", 0, true);
assert(g1.block && /без сторожа/.test(g1.reason) && /\[watch-allow: причина\]/.test(g1.reason) && g1.reason.includes("start /b train.exe"), "gate: a detached launch without a watch is blocked with the command, the instruction and the tag");
assert(!watchGateDecision("start /b train.exe", 1, true).block, "gate: an armed watch of the session lets the launch through");
assert(!watchGateDecision("start /b train.exe # [watch-allow: cheap dump]", 0, true).block, "gate: the exception tag lets it through");
assert(!watchGateDecision("start /b train.exe", 0, false).block && !watchGateDecision("ls", 0, true).block, "gate: the switch disables it; an attached command is never gated");

// silence inside a turn: reported once after the minutes, never interrupted (the call stays in the map)
const running = new Map([["c1", { toolCallId: "c1", toolName: "bash", startedAt: now0, lastUpdateAt: now0 - 45 * 60_000 }], ["c2", { toolCallId: "c2", toolName: "read", startedAt: now0, lastUpdateAt: now0 - 5 * 60_000 }], ["c3", { toolCallId: "c3", toolName: "lsp_callers", startedAt: now0, lastUpdateAt: now0 - 70 * 60_000 }]]);
const silent = silentCalls(running, now0, 30);
assert(silent.length === 2 && silent.every((c) => c.reported) && running.size === 3 && !silent.some((c) => c.toolCallId === "c2"), "silentCalls: the two calls silent past 30 minutes, each marked once; the fresh one not; nothing removed");
assert(silentCalls(running, now0, 30).length === 0, "silentCalls: a reported call is not reported again");

// one watch, two consumers: the background-work registry of pi-subagents (simulated here with its documented shape)
const registry = { version: 1, providers: new Map() };
globalThis[Symbol.for(BACKGROUND_WORK_KEY)] = registry;
const pvc = createWatchService({ file: join(dir, "watches-provider.json"), session: () => "sess-P", cwd: () => dir, pollMs: 1000, onWake: () => {}, onLog: () => {} });
const dispose = registerBackgroundWork(pvc);
const provider = registry.providers.get("resilience-watch");
assert(provider && typeof provider.listActiveWork === "function" && typeof provider.reconcile === "function", "provider: registered in the pi-subagents registry with listActiveWork and reconcile");
const pw1 = pvc.add({ log: "provider.log", grep: "DONE", until: Date.now() + 60_000, message: "p" });
createWatchService({ file: join(dir, "watches-provider.json"), session: () => "sess-Q", cwd: () => dir, pollMs: 1000, onWake: () => {}, onLog: () => {} }).add({ file: "other-session", until: Date.now() + 60_000, message: "not listed for sess-P" });
const listed = provider.listActiveWork({ sessionId: "sess-P", sessionIds: ["sess-P"], nowMs: Date.now() });
assert(listed.length === 1 && listed[0].id === pw1.id && listed[0].sessionId === "sess-P", "provider: lists the session's armed watches only, by id and session");
writeFileSync(join(dir, "provider.log"), "DONE\n");
provider.reconcile();
assert(pvc.list().find((w) => w.id === pw1.id)?.state === "fired" && provider.listActiveWork({ sessionId: "sess-P", sessionIds: ["sess-P"], nowMs: Date.now() }).length === 0, "provider: reconcile ticks the service, a fired watch leaves the list bg_wait waits on");
dispose();
assert(!registry.providers.has("resilience-watch"), "provider: the disposer removes exactly its registration");
delete globalThis[Symbol.for(BACKGROUND_WORK_KEY)];
const late = registerBackgroundWork(pvc);
assert(registry.providers.get("resilience-watch") === undefined && globalThis[Symbol.for(BACKGROUND_WORK_KEY)]?.version === 1 && globalThis[Symbol.for(BACKGROUND_WORK_KEY)]?.providers?.get("resilience-watch")?.name === "resilience-watch", "provider: without a pi-subagents registry one is created in its documented shape and the watches are registered");
globalThis[Symbol.for(BACKGROUND_WORK_KEY)] = { version: 2, providers: new Map() };
assert(typeof registerBackgroundWork(pvc) === "function" && globalThis[Symbol.for(BACKGROUND_WORK_KEY)].providers.size === 0, "provider: a future protocol version is left alone");
late();

aliveA.kill(); aliveB.kill();
rmSync(outDir, { recursive: true, force: true });
rmSync(dir, { recursive: true, force: true });
console.log(`all assertions passed (${passed})`);
