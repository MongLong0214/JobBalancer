// SessionStart: build if needed, start the coordinator and put the shims first in
// PATH for this session. Any failure writes nothing and prints nothing, so
// commands then run directly.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const file = name => join(root, name);
const darwin = process.platform === "darwin";

// Up to date when every output is at least as new as its source.
function built() {
  try {
    return statSync(file("build/jobbalancer")).mtimeMs >= statSync(file("native/client.c")).mtimeMs &&
      (!darwin || statSync(file("build/probe")).mtimeMs >= statSync(file("native/probe.c")).mtimeMs);
  } catch {
    return false;
  }
}

function answers(path) {
  return new Promise(resolve => {
    const socket = createConnection(path, () => resolve(true));
    socket.on("error", () => resolve(false));
    socket.setTimeout(1000, () => resolve(false));
  });
}

async function main() {
  const env = process.env.CLAUDE_ENV_FILE;
  if (!env) return;
  // Without the developer tools, cc on macOS opens an installer window.
  if (!built() && (!darwin || spawnSync("xcode-select", ["-p"], { stdio: "ignore" }).status === 0))
    spawnSync("/bin/sh", [file("native/build.sh")], { cwd: root, stdio: "ignore" });
  if (!built()) return;
  const directory = process.env.JOBBALANCER_STATE_DIR || join(homedir(), ".jobbalancer");
  if (!await answers(join(directory, "socket")))
    spawn(process.execPath, [file("engine/coordinator.js")], { cwd: "/", detached: true, stdio: "ignore" }).unref();
  const shims = "'" + file("build/shims").replaceAll("'", "'\\''") + "'";
  appendFileSync(env, `case ":$PATH:" in *:${shims}:*) ;; *) export PATH=${shims}":$PATH" ;; esac\n`);
}

try {
  await main();
} catch {}
process.exit(0);
