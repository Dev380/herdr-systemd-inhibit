#!/usr/bin/env node
// Hold a logind idle inhibitor while any Herdr agent is working, and release it
// when none is. Idle daemons then pause their own timers instead of trying to
// sleep and failing; see "Why idle, not sleep" in README.md.
//
//   node inhibit.mjs             reconcile once; used by the startup and event
//                                hooks in herdr-plugin.toml
//   node inhibit.mjs             reconcile once; used by the startup and event
//                                hooks in herdr-plugin.toml
//   node inhibit.mjs --keeper    run under systemd-inhibit; exits when no agent
//                                is working or the Herdr server is gone
//   node inhibit.mjs --tab       print the tab-bar icon while the lock is held,
//                                nothing otherwise; for ui.tab_bar_right
//
// The keeper is the inhibited command, so the lock lives exactly as long as
// that process. It also polls the socket, which makes it self-healing: a
// missed event, a restarted server, or a plugin crash cannot leave the
// machine awake forever.
//
// Node built-ins only: Herdr installs just this directory.

import { spawn } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const PLUGIN_ID = "herdr-systemd-inhibit";
// Shown in the tab bar while the lock is held. The tab bar strips ANSI
// sequences, so this is plain text; change it to taste.
const TAB_ICON = "\u2615";
// Agents in these states are doing work worth keeping the machine awake for.
// "blocked" means the agent is waiting on a human, so sleeping is fine then.
const ACTIVE_STATUSES = new Set(["working"]);
// "idle" rather than "sleep": an idle daemon that watches logind's
// BlockInhibited (hypridle does) pauses its own rules while this is held and
// restarts them afterwards. Blocking "sleep" instead lets the daemon fire its
// suspend command once, have it denied, and never retry until the user touches
// the machine. See "Why idle, not sleep" in README.md.
const INHIBIT_WHAT = "idle";
// Backstop only: status events start and stop the lock immediately. The poll
// catches a missed event, a restarted server, or a plugin crash.
const POLL_MS = 60_000;
const MAX_FAILURES = 3;
const REQUEST_TIMEOUT_MS = 3_000;
const LOCK_TIMEOUT_MS = 3_000;
const LOCK_STALE_MS = 15_000;

const PID_FILE = "inhibitor.pid";
const LOCK_FILE = "reconcile.lock";

function log(message) {
	process.stderr.write(`[herdr-systemd-inhibit] ${message}\n`);
}

function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// One request on one connection: Herdr closes ordinary connections after a
// reply. Resolves to { ok: true, result } or { ok: false, error }.
function requestHerdr(socketPath, method, params = {}) {
	const id = `herdr-systemd-inhibit:${process.pid}:${Date.now()}`;
	return new Promise((resolve) => {
		let settled = false;
		let received = "";
		const socket = net.connect(socketPath);
		const finish = (outcome) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(outcome);
		};
		const timer = setTimeout(
			() => finish({ ok: false, error: `timeout after ${REQUEST_TIMEOUT_MS}ms` }),
			REQUEST_TIMEOUT_MS,
		);
		socket.on("connect", () => {
			socket.write(`${JSON.stringify({ id, method, params })}\n`);
		});
		socket.on("error", (error) => finish({ ok: false, error: error.message }));
		socket.on("close", () =>
			finish({ ok: false, error: "connection closed before a reply" }),
		);
		socket.on("data", (chunk) => {
			received += chunk.toString("utf8");
			const end = received.indexOf("\n");
			if (end < 0) return;
			let reply;
			try {
				reply = JSON.parse(received.slice(0, end));
			} catch (error) {
				finish({ ok: false, error: `bad reply: ${error.message}` });
				return;
			}
			if (reply.error) {
				finish({ ok: false, error: reply.error.message ?? "unknown error" });
				return;
			}
			finish({ ok: true, result: reply.result });
		});
	});
}

// null means "could not ask", which callers treat as "leave the lock alone".
async function listAgents(socketPath) {
	const reply = await requestHerdr(socketPath, "agent.list");
	if (!reply.ok) return null;
	const agents = reply.result?.agents;
	return Array.isArray(agents) ? agents : null;
}

function activeAgents(agents) {
	return agents.filter((agent) => ACTIVE_STATUSES.has(agent.agent_status));
}

function describe(agents) {
	const names = agents.map((agent) => agent.agent ?? agent.pane_id);
	const listed = names.slice(0, 4).join(", ");
	const more = names.length > 4 ? ` and ${names.length - 4} more` : "";
	return `${agents.length} agent${agents.length === 1 ? "" : "s"} working (${listed}${more})`;
}

function pidPath(stateDir) {
	return join(stateDir, PID_FILE);
}

// HERDR_PLUGIN_STATE_DIR is set for hooks and actions but not for the tab-bar
// command, so fall back to the directory Herdr creates for this plugin.
function stateDir() {
	if (process.env.HERDR_PLUGIN_STATE_DIR) return process.env.HERDR_PLUGIN_STATE_DIR;
	const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(base, "herdr", "plugins", PLUGIN_ID);
}

function isInhibitor(pid) {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("systemd-inhibit");
	} catch {
		// No procfs: trust the signal check.
		return true;
	}
}

// The --what of a running keeper, so a lock left by an older version that
// blocked a different type gets replaced instead of silently kept.
function inhibitorWhat(pid) {
	try {
		const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
		return argv.find((arg) => arg.startsWith("--what="))?.slice(7) ?? null;
	} catch {
		return null; // Unknown: do not fight over it.
	}
}

function liveInhibitorPid(stateDir) {
	let pid;
	try {
		pid = Number.parseInt(readFileSync(pidPath(stateDir), "utf8").trim(), 10);
	} catch {
		return null;
	}
	if (!Number.isInteger(pid) || pid <= 0 || !isInhibitor(pid)) {
		rmSync(pidPath(stateDir), { force: true });
		return null;
	}
	return pid;
}

function acquireLock(stateDir) {
	const path = join(stateDir, LOCK_FILE);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	for (;;) {
		try {
			closeSync(openSync(path, "wx"));
			return path;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
					rmSync(path, { force: true });
					continue;
				}
			} catch {
				// Released while we looked; retry immediately.
				continue;
			}
			if (Date.now() >= deadline) return null;
			sleepSync(25 + Math.random() * 50);
		}
	}
}

function startInhibitor(stateDir, socketPath, agents) {
	const child = spawn(
		"systemd-inhibit",
		[
			`--what=${INHIBIT_WHAT}`,
			"--mode=block",
			"--who=Herdr",
			`--why=${describe(agents)}`,
			process.execPath,
			SELF,
			"--keeper",
			"--socket",
			socketPath,
		],
		{ detached: true, stdio: "ignore" },
	);
	child.on("error", (error) => log(`could not start systemd-inhibit: ${error.message}`));
	child.unref();
	writeFileSync(pidPath(stateDir), `${child.pid}\n`);
	log(`holding idle inhibitor (pid ${child.pid}) for ${describe(agents)}`);
}

function stopInhibitor(stateDir, pid) {
	try {
		// The keeper is the leader of its own process group (detached spawn),
		// so this also stops the command systemd-inhibit is running.
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// Already gone.
		}
	}
	rmSync(pidPath(stateDir), { force: true });
	log(`released idle inhibitor (pid ${pid})`);
}

async function reconcile(socketPath, stateDir) {
	const lock = acquireLock(stateDir);
	if (!lock) log("reconcile lock is busy; skipping this run");
	try {
		const agents = await listAgents(socketPath);
		if (agents === null) return; // Cannot tell; the keeper polls anyway.
		const active = activeAgents(agents);
		const pid = liveInhibitorPid(stateDir);
		if (active.length > 0 && pid !== null && inhibitorWhat(pid) !== INHIBIT_WHAT) {
			// A keeper from an older version holds a different type; replace it.
			stopInhibitor(stateDir, pid);
			startInhibitor(stateDir, socketPath, active);
		} else if (active.length > 0 && pid === null) {
			startInhibitor(stateDir, socketPath, active);
		} else if (active.length === 0 && pid !== null) {
			stopInhibitor(stateDir, pid);
		}
	} finally {
		if (lock) rmSync(lock, { force: true });
	}
}

// The inhibited command. Exits when the last working agent finishes, or after
// several failed socket polls (server stopped or restarted).
async function keeper(socketPath) {
	let failures = 0;
	for (;;) {
		const agents = await listAgents(socketPath);
		if (agents === null) {
			if (++failures >= MAX_FAILURES) return;
		} else {
			failures = 0;
			if (activeAgents(agents).length === 0) return;
		}
		await sleep(POLL_MS);
	}
}

// ui.tab_bar_right runs this every few seconds: one file read and one signal
// check, so the icon appears and disappears with the lock itself.
function tabIcon(state) {
	const pid = liveInhibitorPid(state);
	if (pid !== null) process.stdout.write(`${TAB_ICON}\n`);
}

async function main() {
	const args = process.argv.slice(2);
	const state = stateDir();
	if (args[0] === "--tab") {
		tabIcon(state);
		return;
	}
	const socketArg = args.indexOf("--socket");
	const socketPath = socketArg >= 0 ? args[socketArg + 1] : process.env.HERDR_SOCKET_PATH;
	if (!socketPath) {
		log("no Herdr socket path; nothing to do");
		return;
	}
	if (args.includes("--keeper")) {
		await keeper(socketPath);
		return;
	}
	mkdirSync(state, { recursive: true });
	await reconcile(socketPath, state);
}

main().catch((error) => {
	log(`${error.message}`);
	process.exitCode = 1;
});
