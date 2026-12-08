// The watch service: liveness contracts for work that outlives a turn. A detached chain (a dump, a trainer, an A/B
// run) is launched with a watch that names its sources (a marker in a log, a marker file, a PID), its deadline and
// its stall; a poller that spends no model calls evaluates the armed watches of this session and wakes it once with
// the facts. The harness never kills what did not declare itself dead: `kill` is opt-in per watch, at the deadline only.
import { openSync, readSync, closeSync, existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export type WatchReason = "event" | "deadline" | "stall";
export interface Watch {
	id: string;
	/** The session that registered the watch; only that session is woken. */
	session: string;
	cwd: string;
	addedAt: number;
	log?: string;
	grep?: string;
	file?: string;
	pid?: number;
	/** Epoch ms; required. */
	until: number;
	/** The log must change at least this often; a silent log fires `stall`. */
	stallMin: number;
	message: string;
	kill?: boolean;
	state: "armed" | "fired" | "cancelled";
	firedAt?: number;
	cancelledAt?: number;
	extendedAt?: number;
	reason?: WatchReason;
	sizeAtAdd?: number;
}
export interface Firing {
	watch: Watch;
	reason: WatchReason;
	/** Short fact lines for the waking turn. */
	facts: string[];
}
export interface FsLike {
	exists(path: string): boolean;
	size(path: string): number | null;
	mtime(path: string): number | null;
	tail(path: string, bytes: number): string;
	pidAlive(pid: number): boolean;
}

const defaultFs: FsLike = {
	exists: (p) => existsSync(p),
	size: (p) => { try { return statSync(p).size; } catch { return null; } },
	mtime: (p) => { try { return statSync(p).mtimeMs; } catch { return null; } },
	tail: (p, bytes) => {
		let fd: number | undefined;
		try {
			const size = statSync(p).size;
			fd = openSync(p, "r");
			const start = Math.max(0, size - bytes);
			const buf = Buffer.alloc(size - start);
			readSync(fd, buf, 0, buf.length, start);
			return buf.toString("utf-8");
		} catch {
			return "";
		} finally {
			if (fd !== undefined) closeSync(fd);
		}
	},
	pidAlive: (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } },
};

export const TAIL_BYTES = 4096;
const REL_RE = /^\+(\d+)([smhd])$/;
const HM_RE = /^(\d{1,2}):(\d{2})$/;

/** `until` as ISO 8601, `HH:MM` (today, or tomorrow when already past) or `+90m` / `+2h`; null when unparseable or past. */
export function parseUntil(text: string, now: number): number | null {
	const t = text.trim();
	if (!t) return null;
	if (REL_RE.test(t)) {
		const m = REL_RE.exec(t)!;
		const n = Number(m[1]);
		const ms = m[2] === "s" ? 1000 : m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000;
		return now + n * ms;
	}
	if (HM_RE.test(t)) {
		const m = HM_RE.exec(t)!;
		const d = new Date(now);
		d.setHours(Number(m[1]), Number(m[2]), 0, 0);
		if (d.getTime() <= now) d.setDate(d.getDate() + 1);
		return d.getTime();
	}
	const ms = Date.parse(t);
	return Number.isFinite(ms) ? ms : null;
}

export const fmtUntil = (ms: number): string => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";

/** The last non-empty line of a log tail, clipped. */
export const lastLine = (tail: string): string => {
	const line = tail.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
	return line.length > 200 ? line.slice(0, 200) + "…" : line;
};

/** One armed watch against the filesystem and the clock: the first of event, stall, deadline; null while it lives. */
export function evaluate(w: Watch, now: number, fs: FsLike = defaultFs): Firing | null {
	const facts: string[] = [];
	const logPath = w.log ? resolve(w.cwd, w.log) : null;
	const logExists = logPath ? fs.exists(logPath) : false;
	const size = logPath && logExists ? fs.size(logPath) : null;
	const mtime = logPath && logExists ? fs.mtime(logPath) : null;
	const tail = logPath && logExists ? fs.tail(logPath, TAIL_BYTES) : "";
	// Only what was written after the registration counts: a marker left by an earlier run of the chain must not wake
	// anyone. The tail is the last TAIL_BYTES; its start offset and the registration size tell where the new text begins.
	// A file smaller than at registration was rewritten (truncated, rotated): all of it is new.
	const tailStart = size === null ? 0 : Math.max(0, size - TAIL_BYTES);
	const newFrom = size !== null && size < (w.sizeAtAdd ?? 0) ? 0 : Math.max(tailStart, w.sizeAtAdd ?? 0);
	const fresh = size === null || size <= newFrom ? "" : tail.slice(Math.max(0, newFrom - tailStart));
	const pidAlive = w.pid ? fs.pidAlive(w.pid) : null;
	const factLine = (): string[] => {
		if (logPath) facts.push(logExists ? `лог ${w.log}: +${Math.max(0, (size ?? 0) - (w.sizeAtAdd ?? 0))} байт с регистрации, молчит ${mtime === null ? "?" : Math.max(0, (now - mtime) / 60_000).toFixed(1)} мин` : `лог ${w.log} ещё не существует`);
		if (pidAlive !== null) facts.push(`PID ${w.pid}: ${pidAlive ? "жив" : "завершён"}`);
		if (tail) facts.push(`последняя строка: ${lastLine(tail)}`);
		return facts;
	};
	// 1. the event: a marker line, a marker file, the exit of the PID
	if (w.grep && logExists) {
		const re = safeRe(w.grep);
		const hit = fresh.split("\n").filter((l) => re.test(l)).slice(-3);
		if (hit.length) return { watch: w, reason: "event", facts: [`совпало /${w.grep}/ в строках, дописанных после регистрации (+${size! - (w.sizeAtAdd ?? 0)} байт): ${hit.map((l) => l.trim().slice(0, 160)).join(" | ")}`, ...factLine()] };
	}
	if (w.file && fs.exists(resolve(w.cwd, w.file))) return { watch: w, reason: "event", facts: [`появился файл ${w.file}`, ...factLine()] };
	if (pidAlive === false) return { watch: w, reason: "event", facts: [`процесс PID ${w.pid} завершился`, ...factLine()] };
	// 2. the stall: the log exists and has not changed for the declared minutes
	if (logExists && mtime !== null && now - mtime > w.stallMin * 60_000) return { watch: w, reason: "stall", facts: [`лог не менялся ${((now - mtime) / 60_000).toFixed(1)} мин (stall ${w.stallMin} мин)`, ...factLine()] };
	// 3. the deadline
	if (now >= w.until) return { watch: w, reason: "deadline", facts: [`дедлайн ${fmtUntil(w.until)} наступил, событие не зафиксировано`, ...factLine()] };
	return null;
}

function safeRe(text: string): RegExp {
	try { return new RegExp(text); } catch { return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")); }
}

const REASON_LABEL: Record<WatchReason, string> = { event: "событие", deadline: "дедлайн", stall: "тишина" };

/** One waking message for the firings of a tick: what fired, when, the facts, the registered instruction. */
export function wakeMessage(firings: Firing[], now: number): string {
	const d = new Date(now);
	const pad = (n: number): string => String(n).padStart(2, "0");
	const local = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
	const stamp = `${d.toISOString().replace("T", " ").slice(0, 19)}Z (${local} по местному времени)`;
	const blocks = firings.map((f) => `**Сторож \`${f.watch.id}\` сработал — ${REASON_LABEL[f.reason]}** · ${stamp}\n\n${f.facts.map((x) => `- ${x}`).join("\n")}\n\nЗарегистрировано: ${f.watch.message}`);
	const ids = firings.map((f) => `\`${f.watch.id}\``).join(", ");
	return `${blocks.join("\n\n---\n\n")}\n\nЗадача: проверь состояние цепочки (хвост лога, процесс), реши — продлить сторож (\`watch extend\`), отменить, починить или продолжить работу — и действуй. Сторожа: ${ids}.`;
}

export interface WatchServiceOptions {
	file: string;
	session: () => string | null;
	cwd: () => string;
	pollMs: number;
	now?: () => number;
	fs?: FsLike;
	onWake: (text: string, firings: Firing[]) => void;
	onLog?: (line: string) => void;
	kill?: (pid: number) => void;
}

export interface AddInput {
	log?: string;
	grep?: string;
	file?: string;
	pid?: number;
	until: number;
	stallMin?: number;
	message: string;
	kill?: boolean;
}

/** The poller and the registry; one instance per session. `tick` is synchronous and cheap: stat calls and a tail read. */
export function createWatchService(o: WatchServiceOptions) {
	const now = o.now ?? (() => Date.now());
	const fs = o.fs ?? defaultFs;
	let timer: NodeJS.Timeout | undefined;
	const read = (): Watch[] => {
		try { return JSON.parse(readFileSync(o.file, "utf-8")) as Watch[]; } catch { return []; }
	};
	const write = (list: Watch[]): void => {
		try {
			mkdirSync(dirname(o.file), { recursive: true });
			writeFileSync(o.file, JSON.stringify(list, null, 1), "utf-8");
		} catch { /* best effort; the next tick reads the file again */ }
	};
	const mine = (w: Watch): boolean => w.session === o.session();
	const nextId = (list: Watch[]): string => {
		const n = list.length + 1;
		let id = `w${n}`;
		while (list.some((w) => w.id === id)) id = `w${Number(id.slice(1)) + 1}`;
		return id;
	};
	const tick = (): Firing[] => {
		const list = read();
		const t = now();
		const fired: Firing[] = [];
		for (const w of list) {
			if (w.state !== "armed" || !mine(w)) continue;
			const f = evaluate(w, t, fs);
			if (f) fired.push(f);
		}
		if (!fired.length) return [];
		// A cancel or an extension may have landed in the registry while this tick evaluated: apply the firings to a fresh
		// read, and only to the watches still armed there — a cancelled watch never fires, an extended one keeps its deadline.
		const fresh = read();
		const byId = new Map(fresh.map((w) => [w.id, w]));
		const applied: Firing[] = [];
		for (const f of fired) {
			const w = byId.get(f.watch.id);
			if (!w || w.state !== "armed" || !mine(w)) continue;
			if (f.reason === "deadline" && t < w.until) continue; // extended past this moment during the tick
			w.state = "fired";
			w.firedAt = t;
			w.reason = f.reason;
			if (f.reason === "deadline" && w.kill && w.pid) { try { o.kill?.(w.pid); } catch { /* the process is gone */ } }
			applied.push({ ...f, watch: w });
		}
		if (applied.length) {
			write(fresh);
			o.onLog?.(`watch fired: ${applied.map((f) => `${f.watch.id}:${f.reason}`).join(", ")}${applied.length < fired.length ? ` (${fired.length - applied.length} skipped: no longer armed)` : ""}`);
			try { o.onWake(wakeMessage(applied, t), applied); } catch (e) { o.onLog?.(`watch wake failed: ${String(e).slice(0, 160)}`); }
		}
		return applied;
	};
	return {
		tick,
		start(): void { if (!timer) timer = setInterval(() => { try { tick(); } catch (e) { o.onLog?.(`watch tick failed: ${String(e).slice(0, 160)}`); } }, o.pollMs); },
		stop(): void { if (timer) clearInterval(timer); timer = undefined; },
		list: (): Watch[] => read(),
		add(p: AddInput): Watch {
			const list = read();
			const w: Watch = { ...p, stallMin: p.stallMin ?? 30, id: nextId(list), session: o.session() ?? "", cwd: o.cwd(), addedAt: now(), state: "armed" };
			if (w.log) { const s = fs.size(resolve(w.cwd, w.log)); w.sizeAtAdd = s ?? 0; }
			list.push(w);
			write(list);
			o.onLog?.(`watch added: ${w.id} ${w.log ?? w.file ?? `pid ${w.pid}`} until ${fmtUntil(w.until)}`);
			return w;
		},
		cancel: (id: string): Watch | null => { const list = read(); const w = list.find((x) => x.id === id); if (!w || !mine(w)) return null; w.state = "cancelled"; w.cancelledAt = now(); write(list); o.onLog?.(`watch cancelled: ${id} (was ${w.reason ?? "armed"})`); return w; },
		extend: (id: string, until: number): Watch | null => { const list = read(); const w = list.find((x) => x.id === id); if (!w || !mine(w)) return null; w.until = until; w.extendedAt = now(); if (w.state === "fired" && w.reason === "deadline") { w.state = "armed"; delete w.reason; } write(list); o.onLog?.(`watch extended: ${id} until ${fmtUntil(until)}`); return w; },
	};
}

/** Absolute path of a watch source against the session's cwd. */
export const sourcePath = (cwd: string, p: string): string => (isAbsolute(p) ? p : resolve(cwd, p));

// ---- The gate on detached launches -----------------------------------------------------------------------------------------
/** `start` (new window or /b), Start-Process, Start-Job, nohup, setsid, a trailing `&` (not `&&`), schtasks, wmic, the node spawn option in its option form only - the bare word, as in a commit message, is not a launch. */
const DETACHED_RE = /(?<!\b(?:npm|yarn|pnpm|npx|git) )\bstart(?:\s+(?:"[^"]*"|'[^']*'))?(?:\s+\/(?:b|min)\b)?\s+[^\s]|\bStart-Process\b|\bStart-Job\b|\bnohup\b|\bsetsid\b|(?<!&)&\s*(?:#.*)?$|\bschtasks\s+\/create\b|\bwmic\s+process\s+call\s+create\b|\bdetached\s*:\s*true\b/i;
const ALLOW_TAG_RE = /\[watch-allow:[^\]]*\]/;
/** Whether a shell command launches a process that outlives the tool call. */
export const detachedLaunch = (command: string): boolean => DETACHED_RE.test(command);
/** The gate: a detached launch needs an armed watch of this session, or the explicit exception tag. A pre-launch check. */
export function watchGateDecision(command: string, armed: number, enabled: boolean): { block: boolean; reason: string } {
	if (!enabled || !detachedLaunch(command) || ALLOW_TAG_RE.test(command) || armed > 0) return { block: false, reason: "" };
	const head = command.trim().split("\n")[0].slice(0, 160);
	return { block: true, reason: `resilience: detached-запуск без сторожа — команда запускает процесс, который переживёт вызов:\n\n${head}\n\nЗарегистрируй сторож инструментом watch (action add: --log <путь> --grep <регекс> | --file <путь> | --pid <n>; until; message — что делать при пробуждении) и повтори запуск: сторож разбудит сессию по событию, тишине или дедлайну, с фактами. Исключение — тег [watch-allow: причина] в команде.` };
}

// ---- Silence inside a turn: reported, never interrupted ----------------------------------------------------------------------
export interface RunningCall {
	toolCallId: string;
	toolName: string;
	startedAt: number;
	lastUpdateAt: number;
	reported?: boolean;
}
/** Running calls with no update for the declared minutes, each reported once; the call itself is left alone. */
export function silentCalls(running: Map<string, RunningCall>, now: number, silentMin: number): RunningCall[] {
	const found: RunningCall[] = [];
	for (const call of running.values()) {
		if (call.reported || now - call.lastUpdateAt < silentMin * 60_000) continue;
		call.reported = true;
		found.push(call);
	}
	return found;
}

// ---- One watch, two consumers: the pi-subagents background-work registry, so bg_wait waits on the same watch ---------------------
export const BACKGROUND_WORK_KEY = "pi-subagents.background-work.v1";
/** Registers the armed watches as background work of their session; `reconcile` ticks, so bg_wait's poll evaluates the watches too. */
export function registerBackgroundWork(service: ReturnType<typeof createWatchService>, name = "resilience-watch"): () => void {
	// pi-subagents creates its registry lazily (at its first provider); the documented shape is created here when absent —
	// its `registry()` accepts an existing object of version 1 with a Map of providers.
	const key = Symbol.for(BACKGROUND_WORK_KEY);
	const globals = globalThis as Record<symbol, { version?: number; providers?: Map<string, unknown> } | undefined>;
	let registry = globals[key];
	if (!registry || registry.version !== 1 || !(registry.providers instanceof Map)) {
		if (registry !== undefined) return () => {}; // a future protocol: stay out
		registry = { version: 1, providers: new Map() };
		globals[key] = registry;
	}
	const provider = {
		name,
		listActiveWork: (ctx?: { sessionId?: string; sessionIds?: readonly string[] }) => service.list().filter((w) => w.state === "armed" && !!ctx?.sessionId && (w.session === ctx.sessionId || (ctx.sessionIds ?? []).includes(w.session))).map((w) => ({ id: w.id, sessionId: w.session })),
		reconcile: () => { service.tick(); },
	};
	const reg = registry as { providers: Map<string, unknown> };
	reg.providers.set(name, provider);
	return () => { if (reg.providers.get(name) === provider) reg.providers.delete(name); };
}
