# JobBalancer

Status: scaffold — features below are planned and are not implemented yet.

## Target features

JobBalancer shares one computer's CPU cores and memory among the builds, tests and renders that AI coding agents run at the same time, so the whole batch finishes sooner without overloading the machine.

References:
- https://github.com/anthropics/claude-code/issues/101193
- https://github.com/robosled/robosled
- https://github.com/Nukesor/pueue
- https://www.gnu.org/software/parallel/parallel.html
- https://www.gnu.org/software/make/manual/html_node/POSIX-Jobserver.html
- https://ninja-build.org/manual.html
- https://doc.rust-lang.org/rustc/jobserver.html
- https://developer.apple.com/documentation/dispatch/dispatchsourcememorypressure
- https://developer.apple.com/documentation/apple-silicon/tuning-your-code-s-performance-for-apple-silicon
- https://code.claude.com/docs/en/hooks
- https://github.com/openai/codex/blob/main/codex-rs/hooks/src/schema.rs

Requirements:
- No setup: after installation it detects cores and memory by itself, and heavy commands from the Claude and Codex coding agents reach it automatically.
- Dynamic allocation: a job alone gets most cores, overlapping jobs share them, and freed cores are used again. Tools that cannot be adjusted while running are sized at start.
- Faster: the same batch finishes sooner than under a fixed four-slot queue in at least 9 of 10 alternating pairs.
- No overload: no memory kill in that comparison, and swap growth and failure rate no higher than the fixed queue.
- No starvation: every job runs, and the longest wait is no longer than under the fixed queue.
- Transparent: output and exit codes are unchanged, commands still run when JobBalancer is broken, and it never bypasses the user's approval flow.
- Explainable: one status command shows running jobs, their cores and memory, and why others wait.
- Proven in real use: seven days of daily work without a rollback, with a memory-kill rate of at most 0.3 percent.
- Public: a README, installation steps, and the measurement method with aggregate results accompany the first release.
- The first version supports Apple Silicon Macs and the Claude and Codex coding agents, and manages CPU cores and memory. A graphical interface, an MCP server, Linux, Windows, other machines and GPUs come later.

Target features become usable only after the corresponding slice is implemented and
verified against its seeded issue and milestone acceptance criteria.

## Benchmark (macOS, Node 20+, clang)

Run `npm run bench -- --policy fixed --batch batch.json --out bench/results/run.json` with optional `--memory-limit-bytes N` (0 disables the limit).
Example batch: `{"jobs":[{"id":"a","kind":"demo","arrivalMs":0,"argv":["node","-v"],"share":"none"}]}`. Scored runs require a clean checkout. Set top-level `"scored":false` for local trials.
Use `"share":{"argument":"-j{cores}"}` to append one argument or `"share":{"environment":"THREADS"}` to set a variable. Jobs may include `expectedPeakBytes`.
Each job starts in its own empty `BENCH_BUILD_DIR` with a fresh per-run `JOBBALANCER_STATE_DIR`. Use PATH commands or absolute executable paths and anonymous IDs and kinds (letters, digits, underscores, hyphens).

## Verification

These commands verify the bootstrap scaffold only; they do not verify the planned features.
They are declared in `.agent-control-plane/project.json`; this list is a copy for
readers, and the manifest is the contract.

- `test` — `npm test`

## Branches

`main` carries release history. `dev` is the integration branch and the default.
Use `feature/*`, `task/*`, `fix/*`, `release/*` and `hotfix/*` for topic branches.
