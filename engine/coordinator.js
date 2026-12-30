import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fixed } from "../bench/policy.js";
import { machineReader } from "./machine.js";

const directory = process.env.JOBBALANCER_STATE_DIR || join(homedir(), ".jobbalancer");
const path = join(directory, "socket");
const probe = fileURLToPath(new URL("../build/probe", import.meta.url));
const execute = promisify(execFile);
const readMachine = machineReader();
let running = [];
let waiting = [];

async function sample(pids) {
  if (process.platform === "darwin") {
    const { stdout } = await execute(probe, pids.map(String), { timeout: 5000 });
    const reading = JSON.parse(stdout);
    return { machine: readMachine(reading), processes: reading.processes };
  }
  const processes = pids.map(pid => {
    try {
      process.kill(pid, 0);
      return { pid, alive: true, startTime: 0 };
    } catch {
      return { pid, alive: false };
    }
  });
  return { processes };
}

// Take one snapshot at a time. Requests arriving during a probe need a new
// identity check, even if their pid happens to appear in the old snapshot.
let sampling = false;
async function schedule() {
  if (sampling || !(running.length || waiting.length)) return;
  sampling = true;
  const jobs = [...running, ...waiting];
  const { machine, processes } = await sample(jobs.map(job => job.pid));
  for (const [index, job] of jobs.entries()) {
    const { alive, startTime, footprintBytes } = processes[index];
    if (!alive || (job.startTime !== undefined && startTime !== job.startTime)) {
      job.gone = true;
      job.socket?.destroy();
      continue;
    }
    job.startTime = startTime;
    job.id = job.pid + ":" + startTime;
    job.footprintBytes = footprintBytes;
  }
  running = running.filter(job => !job.gone);
  waiting = waiting.filter(job => {
    if (job.gone || job.socket.destroyed) return false;
    // The connection can fail after we send go but before the client reads it.
    if (!running.some(active => active.id === job.id)) return true;
    job.socket.end("go\n");
    return false;
  });
  const checked = waiting.filter(job => job.id);
  const starts = fixed({ machine, running, waiting: checked, time: performance.now() });
  for (const { id, cores } of starts) {
    const index = waiting.findIndex(job => job.id === id);
    const [job] = waiting.splice(index, 1);
    job.socket.end("go\n");
    delete job.socket;
    job.cores = cores;
    running.push(job);
  }
  sampling = false;
  if (waiting.some(job => !job.id)) schedule();
}

function request(socket, fields) {
  const [action, pidText, cwd, argc, ...args] = fields;
  const pid = Number(pidText);
  const count = Number(argc);
  if (action !== "run" || !Number.isInteger(pid) || pid <= 0 || pid > 2147483647 ||
      !Number.isInteger(count) || count < 1 || args.length > count) return socket.destroy();
  if (args.length < count) return;
  socket.removeAllListeners("data");
  socket.setTimeout(0);
  const job = { pid, cwd, args, socket };
  const prior = waiting.find(item => item.pid === pid);
  if (prior) {
    prior.socket.destroy();
    waiting.splice(waiting.indexOf(prior), 1, job);
  } else {
    waiting.push(job);
  }
  socket.on("close", () => {
    waiting = waiting.filter(item => item !== job);
  });
  socket.write("wait\n");
  schedule();
}

const server = createServer(socket => {
  socket.on("error", () => socket.destroy());
  socket.setTimeout(5000, () => socket.destroy());
  let data = Buffer.alloc(0);
  socket.on("data", chunk => {
    data = Buffer.concat([data, chunk]);
    if (data.length > 4096) return socket.destroy();
    if (data.at(-1) !== 0) return;
    const fields = data.toString().split("\0");
    fields.pop();
    if (fields.length >= 4) request(socket, fields);
  });
});

async function listen() {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  if (Buffer.byteLength(path) >= (process.platform === "darwin" ? 104 : 108))
    throw new Error("Socket path is too long");
  try {
    await once(server.listen(path), "listening");
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    const stale = lstatSync(path);
    if (!stale.isSocket()) throw error;
    const connection = createConnection(path);
    try {
      await once(connection, "connect");
      connection.destroy();
      process.exit(1);
    } catch (failure) {
      if (failure.code !== "ECONNREFUSED" || lstatSync(path).ino !== stale.ino) throw failure;
      unlinkSync(path);
      await once(server.listen(path), "listening");
    }
  }
}

await listen();
setInterval(schedule, 1000);
setInterval(() => {
  for (const { socket } of waiting) socket.write("wait\n");
}, 500);
