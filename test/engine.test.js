import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { join, resolve } from "node:path";
import { before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const client = "build/jobbalancer";
const coordinator = [process.execPath, "engine/coordinator.js"];
const run = (...args) => [client, "run", "--", ...args];

before(() => execFileSync("npm", ["run", "build"]));

function fixture(t, useHome = false) {
  const dir = mkdtempSync("build/state-");
  const env = { ...process.env, JOBBALANCER_STATE_DIR: dir, TEST_VALUE: "one two" };
  if (useHome) {
    delete env.JOBBALANCER_STATE_DIR;
    env.HOME = resolve(dir);
  }
  const path = join(useHome ? join(dir, ".jobbalancer") : dir, "socket");
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].map(stop));
    rmSync(dir, { recursive: true });
  });
  function start([file, ...args], options = {}) {
    const child = spawn(file, args, { env, timeout: 25000, ...options });
    children.add(child);
    child.once("close", () => children.delete(child));
    return child;
  }
  async function launch(command = coordinator) {
    const child = start(command, { stdio: ["ignore", "ignore", "inherit"] });
    await until(async () => {
      assert.equal(child.exitCode, null);
      const socket = createConnection(path);
      try {
        await once(socket, "connect");
        return true;
      } catch {
        return false;
      } finally {
        socket.destroy();
      }
    });
    return child;
  }
  function sync([file, ...args]) {
    const { error, status, signal, stdout, stderr } = spawnSync(file, args, {
      env, maxBuffer: 8 * 1024 ** 2, timeout: 5000,
    });
    if (error) throw error;
    return { status, signal, stdout, stderr };
  }
  function status(format) {
    const result = sync(format === "json" ? [client, "status", "--json"] : [client, "status"]);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(result.stderr.length, 0);
    return format === "json" ? JSON.parse(result.stdout) : result.stdout.toString();
  }
  return { dir, path, start, launch, sync, status };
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

async function output(child) {
  const stdout = [], stderr = [];
  child.stdout.on("data", chunk => stdout.push(chunk));
  child.stderr.on("data", chunk => stderr.push(chunk));
  const [status, signal] = await once(child, "close");
  return { status, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

async function occupy(start) {
  const jobs = Array.from({ length: 4 }, () => start(run("sh", "-c", "echo ready; exec cat")));
  await Promise.all(jobs.map(job => once(job.stdout, "data")));
  return jobs;
}

test("run preserves large output, binary data, exit codes and fatal signals", async t => {
  const { launch, sync } = fixture(t);
  await launch();
  for (const command of [
    [process.execPath, "-e", "process.stdout.write('a'.repeat(3e6)); process.stderr.write('b'.repeat(2e6))"],
    [process.execPath, "-e", "process.stdout.write(Buffer.from([0,255,10,128,0]))"],
    ["sh", "-c", "echo failure >&2; exit 42"],
    ["sh", "-c", "kill -TERM $$"],
    ["printf", "%s", "", "a b", "z".repeat(16000), "last"],
  ]) {
    assert.deepEqual(sync(run(...command)), sync(command));
  }
});

test("run preserves limits, descriptors, environment, signal dispositions and mask", async t => {
  const { dir, launch, sync } = fixture(t);
  await launch();
  const helper = join(dir, "inheritance");
  execFileSync("cc", ["test/inheritance.c", "-o", helper]);
  const direct = sync([helper, helper]);
  assert.equal(direct.status, 0);
  assert.equal(direct.stdout.toString(), "limit=64 blocked=1 ignored=1 ignored=0 ignored=0 fd=8 value=one two\n");
  assert.deepEqual(sync([helper, client, "run", helper]), direct);
});

test("Ctrl-C reaches the command's process group", { timeout: 10000 }, async t => {
  const { launch, start } = fixture(t);
  await launch();
  async function interrupt(command) {
    const child = start(command, { detached: true });
    const done = output(child);
    await once(child.stdout, "data");
    process.kill(-child.pid, "SIGINT");
    return done;
  }
  const command = ["sh", "-c", "echo ready; exec sleep 30"];
  const direct = await interrupt(command);
  assert.equal(direct.signal, "SIGINT");
  assert.deepEqual(await interrupt(run(...command)), direct);
});

test("a missing coordinator does not delay execution or add output", t => {
  const { sync } = fixture(t);
  const command = ["sh", "-c", "echo hello; echo error >&2; exit 19"];
  assert.deepEqual(sync(run(...command)), sync(command));
  for (const [file, code] of [["missing-command-for-jobbalancer-test", 127], ["./build", 126]]) {
    const result = sync(run(file));
    assert.equal(result.status, code);
    assert.equal(result.stdout.length, 0);
    assert.match(result.stderr.toString(), /^[^\n]+\n$/);
  }
});

test("wrong usage exits 2 with one usage line on stderr", t => {
  const { sync } = fixture(t);
  for (const args of [[], ["run"], ["run", "--"], ["status", "--text"], ["status", "--json", "x"], ["start"]]) {
    const result = sync([client, ...args]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout.length, 0);
    assert.match(result.stderr.toString(), /^usage: [^\n]+\n$/);
  }
});

test("silence, unread requests and lost connections time out, but heartbeats keep a job waiting",
  { timeout: 20000 }, async t => {
    const modes = ["silent", "unread", "lost", "repeated", "heartbeat", "recovered"];
    await Promise.all(modes.map(async mode => {
      const { path, start, sync } = fixture(t);
      const sockets = [];
      const server = createServer({ pauseOnConnect: mode === "unread" }, socket => {
        const nth = sockets.push(socket);
        if (mode === "lost") server.close();
        socket.on("error", () => socket.destroy());
        if (mode === "silent" || mode === "unread") return;
        socket.once("data", () => {
          // "recovered": one loss, then a connection that stays up for 10.5 s and drops.
          if (mode === "heartbeat" || (mode === "recovered" && nth === 2)) {
            const timer = setInterval(() => socket.write("wait\n"), 500);
            socket.once("close", () => clearInterval(timer));
            setTimeout(() => mode === "heartbeat" ? socket.end("go\n") : socket.destroy(), 10500);
          } else {
            socket.end(mode === "recovered" && nth === 3 ? "go\n" : "wait\n");
          }
        });
      });
      t.after(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
      });
      await once(server.listen(path), "listening");
      const command = ["printf", "%s", "x".repeat(16000)];
      const direct = sync(command);
      const startTime = performance.now();
      assert.deepEqual(await output(start(run(...command), { timeout: 15000 })), direct);
      const elapsed = performance.now() - startTime;
      if (mode === "repeated") {
        // Each reconnect answers wait and drops again: the first loss still starts the clock.
        assert.ok(sockets.length > 2 && elapsed < 11500, `${sockets.length} connections, ${elapsed} ms`);
      } else {
        assert.equal(sockets.length, mode === "recovered" ? 3 : 1);
      }
      assert.ok(elapsed >= (mode === "heartbeat" || mode === "recovered" ? 10450 : 9900));
    }));
  });

test("only one coordinator owns a private state directory and a stale socket is replaced", async t => {
  const { launch, start, dir, path } = fixture(t);
  const first = await launch();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const duplicate = await output(start(coordinator));
  assert.equal(duplicate.status, 1);
  assert.equal(first.exitCode, null);
  await stop(first);
  assert.ok(statSync(path).isSocket());
  await launch();
});

test("a queued command runs exactly once across a coordinator restart", { timeout: 15000 }, async t => {
  const { dir, start, launch } = fixture(t);
  const daemon = await launch();
  await occupy(start);
  const file = join(dir, "lines");
  const child = start(run("sh", "-c", 'echo started >> "$1"', "append", file));
  const done = output(child);
  await delay(1200);
  assert.ok(!existsSync(file));
  await stop(daemon);
  await delay(250);
  assert.ok(!existsSync(file));
  await launch();
  assert.equal((await done).status, 0);
  assert.equal(readFileSync(file, "utf8"), "started\n");
});

test("a running command continues exactly once when its coordinator dies", async t => {
  const { dir, start, launch } = fixture(t);
  const daemon = await launch();
  const file = join(dir, "lines");
  const child = start(run("sh", "-c", 'echo started >> "$1"; read line', "append", file));
  const done = output(child);
  await until(() => existsSync(file));
  await stop(daemon);
  child.stdin.end("finish\n");
  assert.equal((await done).status, 0);
  assert.equal(readFileSync(file, "utf8"), "started\n");
});

test("commands nested in running jobs start at once and are not jobs of their own", {
  skip: process.platform !== "darwin",
}, async t => {
  const { launch, start, status } = fixture(t);
  await launch();
  const jobs = Array.from({ length: 4 }, () =>
    start(run("sh", "-c", '"$0" run -- sh -c "echo inner; exec cat"; exit $?', client)));
  let started = 0;
  for (const job of jobs) job.stdout.once("data", () => started++);
  await until(() => started === 4);
  const { running, waiting } = status("json");
  assert.deepEqual(new Set(running.map(job => job.pid)), new Set(jobs.map(job => job.pid)));
  assert.deepEqual(waiting, []);
  const done = jobs.map(output);
  for (const job of jobs) job.stdin.end();
  for (const result of await Promise.all(done)) assert.equal(result.status, 0);
});

test("status reports a missing coordinator on stderr", t => {
  const { sync } = fixture(t);
  for (const command of [[client, "status"], [client, "status", "--json"]]) {
    const result = sync(command);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
    assert.match(result.stderr.toString(), /^[^\n]+\n$/);
  }
});

test("status and JSON show the same resources and queue in arrival order", async t => {
  const { launch, start, status } = fixture(t, true);
  await launch();
  assert.deepEqual(status("json"), { running: [], waiting: [] });
  const active = await occupy(start);
  const first = start(run("sh", "-c", "exec cat", "first"));
  await until(() => status("json").waiting.length === 1);
  const second = start(run("sh", "-c", "exec cat", "second"));
  await until(() => {
    const { running, waiting } = status("json");
    return waiting.length === 2 && waiting.every(job => job.reason.includes("four slots")) &&
      (process.platform !== "darwin" || running.every(job => job.memoryBytes > 0 && job.coresInUse !== null));
  });
  const { running, waiting } = status("json");
  const text = status();
  assert.deepEqual(new Set(running.map(job => job.pid)), new Set(active.map(child => child.pid)));
  assert.match(text, /Running \(4\)/);
  for (const job of running) {
    assert.ok(!("cores" in job));
    assert.ok(text.includes(job.pid + "  " + job.command + "  ("));
    if (process.platform === "darwin") {
      // Idle cat, measured rather than granted.
      assert.ok(job.memoryBytes > 0 && job.coresInUse >= 0 && job.coresInUse < 0.5);
      assert.match(text, /\([0-9.]+ cores in use, [0-9.]+ MiB\)/);
    } else {
      assert.equal(job.memoryBytes, null);
      assert.equal(job.coresInUse, null);
      assert.match(text, /\(cores in use unknown, memory unavailable\)/);
    }
  }
  assert.deepEqual(waiting.map(job => job.pid), [first.pid, second.pid]);
  assert.match(text, /Waiting \(2\)/);
  assert.ok(text.indexOf("first") < text.indexOf("second"));
  for (const { pid, command, reason } of waiting) {
    assert.equal(reason, "All four slots are in use.");
    assert.ok(text.includes(pid + "  " + command + "  " + reason));
  }

  const cancelled = start(run("cat"));
  await until(() => status("json").waiting.length === 3);
  await stop(cancelled);
  await until(() => status("json").waiting.length === 2);
  active[0].stdin.end();
  await until(() => status("json").running.some(job => job.pid === first.pid));
  assert.deepEqual(status("json").waiting.map(job => job.pid), [second.pid]);
});

test("status answers from the last snapshot while a probe is blocked", {
  skip: process.platform !== "darwin",
}, async t => {
  const { dir, launch, start, status } = fixture(t);
  // Give this coordinator a private probe so no other reader has to wait.
  for (const name of ["engine", "bench"]) symlinkSync(resolve(name), join(dir, name));
  mkdirSync(join(dir, "build"));
  writeFileSync(join(dir, "build", "probe"), [
    "#!/bin/sh",
    'if test -f "$JOBBALANCER_STATE_DIR/block"; then',
    '  touch "$JOBBALANCER_STATE_DIR/probing"',
    '  while test -f "$JOBBALANCER_STATE_DIR/block"; do sleep 0.05; done',
    '  exit 1',
    "fi",
    'exec build/probe "$@"',
  ].join("\n"), { mode: 0o755 });
  await launch([process.execPath, "--preserve-symlinks-main", join(dir, "engine/coordinator.js")]);
  // One busy core, so cores in use is measured from CPU time.
  const active = start(run("sh", "-c", "echo ready; while :; do :; done"));
  await once(active.stdout, "data");
  // Unknown until two samples after go.
  assert.equal(status("json").running[0].coresInUse, null);
  assert.match(status(), /\(cores in use unknown, /);
  // A busy machine gives the loop only part of a core, but never none and never more than one.
  await until(() => {
    const [job] = status("json").running;
    return job.memoryBytes > 0 && job.coresInUse > 0 && job.coresInUse < 1.5;
  });
  const gate = join(dir, "block");
  writeFileSync(gate, "");
  await until(() => existsSync(join(dir, "probing")));
  const next = start(run("cat"));
  try {
    await until(() => status("json").waiting[0]?.pid === next.pid);
    const [cached] = status("json").running;
    assert.equal(cached.pid, active.pid);
    assert.ok(cached.memoryBytes > 0);
    const memory = (cached.memoryBytes / 1024 ** 2).toFixed(1);
    assert.ok(status().includes(`(${cached.coresInUse.toFixed(1)} cores in use, ${memory} MiB)`));
  } finally {
    unlinkSync(gate);
  }
  // A failed sample leaves the snapshot intact until the next healthy one.
  await until(() => status("json").running.some(job => job.pid === next.pid));
});
