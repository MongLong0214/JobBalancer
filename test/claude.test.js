import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { join, resolve } from "node:path";
import { before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const shims = resolve("build/shims");
const client = resolve("build/jobbalancer");
const tools = ["swift", "cargo", "go", "xcodebuild", "ninja", "ffmpeg"];
// zsh -f skips startup files that could change PATH.
const shells = [["/bin/sh"], ["/bin/bash"], ["/bin/zsh", "-f"]].filter(([path]) => existsSync(path));
const quiet = { status: 0, signal: null, stdout: "", stderr: "" };

before(() => execFileSync("npm", ["run", "build"]));

// Stands in for every tool: prints its path and arguments, appends them to
// $LINES_FILE when set, and ends as the arguments ask.
const fakeTool = `#!/bin/sh
printf '%s\\n' "$0" "$@"
echo "$# arguments" >&2
if [ -n "$LINES_FILE" ]; then echo "$*" >> "$LINES_FILE"; fi
case " $* " in
  *" --hold "*) read line ;;
  *" --fail "*) exit 42 ;;
  *" --signal "*) kill -TERM $$ ;;
esac
`;

const heavy = [
  ["swift", "build"], ["swift", "test", "--parallel"], ["swift", "-v", "build"],
  ["cargo", "build"], ["cargo", "+nightly", "b"], ["cargo", "test"], ["cargo", "t"], ["cargo", "check"],
  ["cargo", "c"], ["cargo", "clippy"], ["cargo", "bench"], ["cargo", "doc"], ["cargo", "install", "x"],
  ["cargo", "nextest", "run"],
  ["go", "build", "./..."], ["go", "test"], ["go", "install"],
  ["xcodebuild"], ["xcodebuild", "-scheme", "App", "build"], ["ninja"], ["ninja", "-C", "out"],
  ["ffmpeg", "-i", "in.mov", "out.mp4"],
];
const light = [
  ["swift"], ["swift", "run"], ["swift", "--version"], ["swift", "package", "init"],
  ["cargo", "run"], ["cargo", "--version"], ["cargo", "fmt"],
  ["go", "run", "."], ["go", "version"], ["go", "env"],
  ["xcodebuild", "-version"], ["xcodebuild", "-list"], ["xcodebuild", "-showsdks"],
  ["xcodebuild", "-project", "App.xcodeproj", "-showBuildSettings"],
  ["ninja", "--version"], ["ninja", "-h"],
  ["ffmpeg", "-version"], ["ffmpeg", "-hide_banner", "-codecs"], ["ffmpeg", "-h"], ["ffmpeg", "--help"],
];

function fixture(t) {
  const dir = resolve(mkdtempSync("build/claude-"));
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  mkdirSync(bin);
  mkdirSync(state);
  for (const tool of tools) writeFileSync(join(bin, tool), fakeTool, { mode: 0o755 });
  const env = { ...process.env, JOBBALANCER_STATE_DIR: state, PATH: `${shims}:${bin}:${process.env.PATH}` };
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].map(stop));
    rmSync(dir, { recursive: true, force: true });
  });
  function start([file, ...args], options = {}) {
    const child = spawn(file, args, { env, timeout: 25000, ...options });
    children.add(child);
    child.once("close", () => children.delete(child));
    return child;
  }
  // Asynchronous, so a recorder in this process can answer.
  const run = (command, more = {}) => output(start(command, { env: { ...env, ...more } }));
  return { dir, bin, socket: join(state, "socket"), env, start, run };
}

async function output(child) {
  const stdout = [], stderr = [];
  child.stdout.on("data", chunk => stdout.push(chunk));
  child.stderr.on("data", chunk => stderr.push(chunk));
  const [status, signal] = await once(child, "close");
  return { status, signal, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "close");
  child.kill("SIGKILL");
  await exit;
}

async function until(predicate) {
  const end = performance.now() + 5000;
  while (!await predicate()) {
    assert.ok(performance.now() < end, "timed out waiting for condition");
    await delay(20);
  }
}

async function all(run, commands, more) {
  const results = [];
  for (const command of commands) results.push(await run(command, more));
  return results;
}

// A coordinator that records each request's arguments and starts it at once.
async function recorder(t, path) {
  const requests = [];
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    let data = "";
    socket.on("data", chunk => {
      data += chunk;
      const fields = data.split("\0");
      fields.pop();
      if (!data.endsWith("\0") || fields.length < 4 || fields.length - 4 < Number(fields[3])) return;
      requests.push(fields.slice(4));
      socket.end("go\n");
    });
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  await once(server.listen(path), "listening");
  return requests;
}

function answers(path) {
  return new Promise(resolve => {
    const socket = createConnection(path, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

async function coordinator(socket, start) {
  const daemon = start([process.execPath, "engine/coordinator.js"], { stdio: ["ignore", "ignore", "inherit"] });
  await until(() => answers(socket));
  return daemon;
}

// A private copy of the plugin, so the coordinator its hook starts can be found by path.
function plugin(root, built = true) {
  mkdirSync(join(root, "bench"), { recursive: true });
  for (const name of ["hooks", "native", "engine", "bench/policy.js"]) cpSync(name, join(root, name), { recursive: true });
  if (!built) return root;
  mkdirSync(join(root, "build/shims"), { recursive: true });
  for (const name of ["jobbalancer", "probe"])
    if (existsSync(join("build", name))) copyFileSync(join("build", name), join(root, "build", name));
  for (const tool of ["jobbalancer", ...tools]) symlinkSync("../jobbalancer", join(root, "build/shims", tool));
  return root;
}

function hook(root, env) {
  return output(spawn(process.execPath, [join(root, "hooks/session-start.js")], { env, stdio: ["ignore", "pipe", "pipe"] }));
}

function coordinators(root) {
  const script = join(root, "engine/coordinator.js");
  return execFileSync("ps", ["-ww", "-A", "-o", "pid=", "-o", "args="], { encoding: "utf8" })
    .split("\n").filter(line => line.includes(script)).map(line => Number(line.trim().split(/\s+/)[0]));
}

function killCoordinators(t, root) {
  t.after(() => {
    for (const pid of coordinators(root)) process.kill(pid, "SIGKILL");
  });
}

// What Claude Code does for each Bash command: apply the env file, then run it.
const inSession = (command, shell = ["/bin/sh"]) =>
  [...shell, "-c", `if [ -f "$CLAUDE_ENV_FILE" ]; then . "$CLAUDE_ENV_FILE"; fi; ${command}`];

function lines(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

test("the shims queue heavy forms of each tool and run light forms without opening the socket", async t => {
  const { bin, socket, run } = fixture(t);
  const requests = await recorder(t, socket);
  for (const [tool, ...args] of heavy) {
    assert.deepEqual(await run([tool, ...args]), await run([join(bin, tool), ...args]));
    assert.deepEqual(requests.splice(0), [[tool, ...args]]);
  }
  for (const [tool, ...args] of light)
    assert.deepEqual(await run([tool, ...args]), await run([join(bin, tool), ...args]));
  assert.deepEqual(requests, []);
});

test("the shims keep arguments, output, exit codes and signals, with and without a coordinator", async t => {
  const { bin, socket, run } = fixture(t);
  const commands = [
    ["swift", "build", "", "a b", "'\"$x", "z".repeat(16000)],
    ["cargo", "build", "--fail"],
    ["go", "test", "--signal"],
    ["ninja", "--version", "--fail"],
  ];
  const direct = await all(run, commands.map(([tool, ...args]) => [join(bin, tool), ...args]));
  assert.equal(direct[1].status, 42);
  assert.equal(direct[2].signal, "SIGTERM");
  // No coordinator: the client finds no socket and starts each command at once, far
  // inside the 10 s it would wait for a silent coordinator, however busy the machine is.
  for (const [index, command] of commands.entries()) {
    const begin = performance.now();
    assert.deepEqual(await run(command), direct[index]);
    assert.ok(performance.now() - begin < 5000);
  }
  const requests = await recorder(t, socket);
  assert.deepEqual(await all(run, commands), direct);
  // The coordinator's description of a long argument list is capped.
  assert.deepEqual(requests.map(args => args.slice(0, 2)), commands.slice(0, 3).map(args => args.slice(0, 2)));
});

test("the shim runs the next tool in PATH, past a second installation, and reports a missing one", async t => {
  const { dir, bin, socket, run } = fixture(t);
  const requests = await recorder(t, socket);
  const [skipped, second, later] = ["skipped", "second", "later"].map(name => join(dir, name));
  for (const path of [skipped, second, later]) mkdirSync(path);
  writeFileSync(join(skipped, "swift"), fakeTool, { mode: 0o644 });
  mkdirSync(join(skipped, "cargo"));
  for (const tool of ["swift", "cargo"]) writeFileSync(join(later, tool), fakeTool, { mode: 0o755 });
  copyFileSync(client, join(second, "jobbalancer"));
  for (const tool of ["swift", "cargo"]) symlinkSync("jobbalancer", join(second, tool));
  for (const PATH of [`${shims}:${second}:${skipped}:${bin}:${later}`, `${second}:${shims}:${skipped}:${bin}:${later}`]) {
    for (const tool of ["swift", "cargo"]) {
      assert.deepEqual(await run([tool, "build"], { PATH }), await run([join(bin, tool), "build"]));
      assert.deepEqual(requests.splice(0), [[tool, "build"]]);
    }
  }
  const missing = await run(["swift", "build"], { PATH: `${shims}:${second}:${skipped}` });
  assert.deepEqual(missing, { ...quiet, status: 127, stderr: "swift: command not found\n" });
  assert.deepEqual(requests, []);
});

test("a command runs exactly once when the client is gone, the hook fails or there is no compiler", async t => {
  const { dir, bin, env, run } = fixture(t);
  const file = join(dir, "lines");
  const original = `${bin}:${process.env.PATH}`;

  // The client removed: the shell skips the dangling link.
  const removed = join(dir, "removed");
  mkdirSync(join(removed, "shims"), { recursive: true });
  copyFileSync(client, join(removed, "jobbalancer"));
  symlinkSync("../jobbalancer", join(removed, "shims", "swift"));
  unlinkSync(join(removed, "jobbalancer"));
  for (const shell of shells) {
    const result = await run([...shell, "-c", "swift build"], { PATH: `${removed}/shims:${original}`, LINES_FILE: file });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(lines(file), "build\n");
    unlinkSync(file);
  }

  // The hook cannot write its line; the hook cannot build because there is no compiler.
  const toolbox = join(dir, "toolbox");
  mkdirSync(toolbox);
  for (const name of ["sh", "mkdir", "ln", "mv", "uname"])
    symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim(), join(toolbox, name));
  symlinkSync(join(bin, "swift"), join(toolbox, "swift"));
  const unwritable = plugin(join(dir, "unwritable"));
  const uncompiled = plugin(join(dir, "uncompiled"), false);
  killCoordinators(t, unwritable);
  for (const [root, CLAUDE_ENV_FILE, PATH] of [
    [unwritable, join(dir, "missing", "env"), original],
    [uncompiled, join(dir, "env"), toolbox],
  ]) {
    const session = { PATH, CLAUDE_ENV_FILE, LINES_FILE: file };
    assert.deepEqual(await hook(root, { ...env, ...session }), quiet);
    assert.ok(!existsSync(CLAUDE_ENV_FILE));
    const result = await run(inSession("swift build"), session);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(lines(file), "build\n");
    unlinkSync(file);
  }
  assert.ok(!existsSync(join(uncompiled, "build/jobbalancer")));
});

test("a command runs exactly once when the coordinator cannot start", async t => {
  const { dir, env, run } = fixture(t);
  const root = plugin(join(dir, "plugin"));
  killCoordinators(t, root);
  const file = join(dir, "lines");
  // A file where the state directory should be.
  const JOBBALANCER_STATE_DIR = join(dir, "blocked");
  writeFileSync(JOBBALANCER_STATE_DIR, "");
  const session = { CLAUDE_ENV_FILE: join(dir, "env"), JOBBALANCER_STATE_DIR, LINES_FILE: file };
  assert.deepEqual(await hook(root, { ...env, ...session }), quiet);
  const begin = performance.now();
  const result = await run(inSession("command -v swift; swift build"), session);
  // Far inside the 10 s wait for a silent coordinator.
  assert.ok(performance.now() - begin < 5000);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith(join(root, "build/shims/swift") + "\n"), result.stdout);
  assert.equal(lines(file), "build\n");
});

test("a queued command runs exactly once when its coordinator dies while it waits", { timeout: 20000 }, async t => {
  const { dir, socket, start, run } = fixture(t);
  const daemon = await coordinator(socket, start);
  const holders = Array.from({ length: 4 }, () => start([client, "run", "--", "sh", "-c", "echo ready; exec cat"]));
  await Promise.all(holders.map(job => once(job.stdout, "data")));
  const file = join(dir, "lines");
  const done = run(["swift", "build"], { LINES_FILE: file });
  await delay(1200);
  assert.equal(lines(file), "");
  await stop(daemon);
  assert.equal((await done).status, 0);
  assert.equal(lines(file), "build\n");
});

test("a running command continues exactly once when its coordinator dies", async t => {
  const { dir, socket, env, start } = fixture(t);
  const daemon = await coordinator(socket, start);
  const file = join(dir, "lines");
  const child = start(["swift", "build", "--hold"], { env: { ...env, LINES_FILE: file } });
  const done = output(child);
  await until(() => existsSync(file));
  await stop(daemon);
  child.stdin.end("finish\n");
  assert.equal((await done).status, 0);
  assert.equal(lines(file), "build --hold\n");
});

test("the hook's PATH line works in each shell with a space and quotes in the path, and only once", async t => {
  const { dir, bin, socket, env, run } = fixture(t);
  const requests = await recorder(t, socket);
  const root = plugin(join(dir, `it's a "plugin"`));
  killCoordinators(t, root);
  const PATH = `${bin}:${process.env.PATH}`;
  const session = { PATH, CLAUDE_ENV_FILE: join(dir, "env") };
  for (let time = 0; time < 2; time++) assert.deepEqual(await hook(root, { ...env, ...session }), quiet);
  const first = join(root, "build/shims");
  for (const shell of shells) {
    const result = await run(inSession('. "$CLAUDE_ENV_FILE"; printf "%s\\n" "$PATH"; swift build', shell), session);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split("\n")[0], `${first}:${PATH}`);
    assert.deepEqual(requests.splice(0), [["swift", "build"]]);
    const present = `${bin}:${first}`;
    assert.equal((await run(inSession('printf "%s\\n" "$PATH"', shell), { ...session, PATH: present })).stdout, present + "\n");
  }
  // The recorder answered, so the hook started no coordinator.
  assert.deepEqual(coordinators(root), []);
});

test("the coordinator outlives the hook, and two hooks at once leave one", async t => {
  const { dir, socket, env } = fixture(t);
  const root = plugin(join(dir, "plugin"));
  killCoordinators(t, root);
  const session = { ...env, CLAUDE_ENV_FILE: join(dir, "env") };
  assert.deepEqual(await Promise.all([hook(root, session), hook(root, session)]), [quiet, quiet]);
  await until(() => answers(socket));
  await until(() => coordinators(root).length === 1);
  const running = coordinators(root);
  assert.deepEqual(await hook(root, session), quiet);
  await delay(500);
  assert.deepEqual(coordinators(root), running);
  assert.ok(await answers(socket));
});

test("the plugin registers only a SessionStart hook, so it has no say in permission decisions", () => {
  assert.deepEqual(Object.keys(JSON.parse(readFileSync("hooks/hooks.json", "utf8")).hooks), ["SessionStart"]);
  const manifest = JSON.parse(readFileSync(".claude-plugin/plugin.json", "utf8"));
  for (const key of ["hooks", "commands", "agents", "skills", "mcpServers", "lspServers", "outputStyles"])
    assert.ok(!(key in manifest), key);
  for (const name of ["commands", "agents", "skills", ".mcp.json", ".lsp.json"])
    assert.ok(!readdirSync(".").includes(name), name);
});

test("Claude Code decides the same with and without the plugin and runs the allowed command through the shim", {
  skip: process.env.JOBBALANCER_TEST_CLAUDE !== "1" && "set JOBBALANCER_TEST_CLAUDE=1 to run the real claude",
  timeout: 900000,
}, async t => {
  const { dir, bin, socket, env, start } = fixture(t);
  const requests = await recorder(t, socket);
  const file = join(dir, "lines");
  writeFileSync(join(bin, "swift"), '#!/bin/sh\necho "$*" >> "$LINES_FILE"\necho "Build complete"\n', { mode: 0o755 });
  const work = join(dir, "work");
  mkdirSync(work);
  const session = Object.fromEntries(Object.entries(env)
    .filter(([key]) => key !== "CLAUDECODE" && !key.startsWith("CLAUDE_CODE_")));
  Object.assign(session, { PATH: `${bin}:${process.env.PATH}`, LINES_FILE: file });

  async function decide(permissions, withPlugin) {
    const args = [
      "-p", "Run exactly this shell command with the Bash tool, once, and do nothing else: swift build",
      "--model", "haiku", "--output-format", "stream-json", "--verbose", "--no-session-persistence",
      "--max-turns", "3", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--settings", JSON.stringify({ permissions }),
      ...(withPlugin ? ["--plugin-dir", resolve(".")] : []),
    ];
    const result = await output(start(["claude", ...args], {
      env: session, cwd: work, timeout: 300000, stdio: ["ignore", "pipe", "pipe"],
    }));
    const content = result.stdout.split("\n").filter(Boolean).map(line => JSON.parse(line))
      .flatMap(event => Array.isArray(event.message?.content) ? event.message.content : []);
    const use = content.find(item => item.type === "tool_use" && item.name === "Bash");
    assert.equal(use?.input.command, "swift build", result.stdout + result.stderr);
    const answer = content.find(item => item.type === "tool_result" && item.tool_use_id === use.id);
    const text = [answer.content].flat().map(part => typeof part === "string" ? part : part.text).join("");
    return { error: Boolean(answer.is_error), text };
  }

  const decisions = [];
  for (const permissions of [{}, { allow: ["Bash(swift build)"] }, { deny: ["Bash(swift build)"] }]) {
    const without = await decide(permissions, false);
    assert.deepEqual(await decide(permissions, true), without);
    decisions.push(without);
  }
  const [none, allowed, denied] = decisions;
  assert.ok(none.error && denied.error && none.text !== denied.text, JSON.stringify(decisions));
  assert.deepEqual(allowed, { error: false, text: "Build complete" });
  assert.equal(lines(file), "build\nbuild\n");
  assert.deepEqual(requests, [["swift", "build"]]);
});
