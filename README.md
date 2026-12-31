# JobBalancer

Status: early. On macOS, commands run through a queue with four fixed slots,
`jobbalancer status` explains every wait, and a Claude Code plugin sends heavy
commands to the queue. Dynamic allocation, the Codex integration and the paired
comparison are not done yet.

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

## Claude Code plugin

Install it from the repository, or give the path of a checkout instead:

```sh
claude plugin install jobbalancer --marketplace MongLong0214/JobBalancer
```

`claude --plugin-dir <checkout>` loads it for one session only. The plugin needs
Node 20+ on PATH and, on macOS, the Command Line Tools. When a session starts it
builds the client if needed, starts the coordinator and puts `build/shims` first
in PATH. The command text does not change, so permission rules and prompts
decide as before. A queued command waits for a slot, then the shim runs the real
tool in its place. If any part fails, commands run directly.

Queued, by the first argument that does not start with `-` or `+`:
`swift build` and `test`; `cargo build`, `b`, `test`, `t`, `check`, `c`, `clippy`,
`bench`, `doc`, `install` and `nextest`; `go build`, `test` and `install`. Also
`xcodebuild`, `ninja` and `ffmpeg`, except version, help and listing queries.

Not queued: commands given by absolute path, commands in Claude Code's sandbox
(it blocks Unix sockets), and `make`, `npm`, `python`, `swift run` and
`cargo run`, which can be servers that never end. `jobbalancer status` works in
a session.

## Benchmark (macOS, Node 20+, clang)

The Swift workloads target macOS 14+. For `swift-test`, use Command Line Tools
with Swift Testing (Swift 6.2.4 works without Xcode). The runner checks for
`Testing.framework` under the developer directory selected by `xcode-select -p`.
The other workloads use Python 3 with NumPy and FFmpeg with lavfi, testsrc2
and libx264. The runner checks the selected tools before scheduling and downloads nothing.

```sh
npm run bench -- --policy fixed --batch bench/mixed.json --out bench/results/fixed.json
npm run bench -- --core-limits --out bench/results/limits.json
npm run bench -- --core-limits --kinds swift-test,serial --out bench/results/retry.json
```

`bench/mixed.json` starts one build alone. Two bursts fill the four fixed
slots and queue more work, with a solo numeric job between them. On 12 cores
the fixed simulation predicts a finish at 637 s and a longest wait of 159 s.
The last jobs arrive at 430 s. The estimate uses the measured four-core times
of 36 s for builds, 39 s for tests, 76 s for numeric work, 62 s for encoding
and about 66 s for serial work. It counts only the 45 s hold for memory jobs.
Calibrate `size` in `bench/workloads.js` using only fixed runs or the core-limit
sweep. Keep the same sizes and offsets when comparing policies.

For built-in jobs, specify only `id`, `kind` and `arrivalMs`. Each gets a fresh
directory. The runner generates sources before timing begins.

| Kind | Timed work and share |
| --- | --- |
| `swift-build` | Build the generated package with `-j N` |
| `swift-test` | Build from scratch with `-j N` and run Swift Testing with `--parallel`. Only the build follows the share. |
| `numeric` | Multiply seeded NumPy matrices with `OMP_NUM_THREADS` and `OPENBLAS_NUM_THREADS` set to N |
| `serial` | Run a single-threaded Python integer loop without a share |
| `memory` | Fill 4 GiB with random bytes and hold them for 45 seconds without a share |
| `encode` | Generate testsrc2 frames and encode H.264 with `-threads N`, discarding the output |

Swift scratch, package and module caches are private to each job. The sweep
runs one job at a time at 1, 2, 4, 8 and all available cores. It repeats the
serial control unchanged. The sweep skips memory unless explicitly selected
with `--kinds memory` or a comma-separated list such as `--kinds serial,memory`.
The mixed batch includes four memory jobs, two of which overlap for about
8 GiB of combined memory use. The table shows seconds, actual average cores and outside cores.
JSON records `limit`, requested `cores` (null for serial and memory), `runMs`, and
`averageCores` (process-tree CPU milliseconds divided by elapsed milliseconds).
Check the reported NumPy BLAS backend and compare the numeric rows. Some
backends ignore the thread settings, so measured usage can exceed the request
or stay flat across limits.

`outsideCores` estimates how many cores other work used on average. For each
isolated job, the runner subtracts job CPU time from the increase in machine-wide
busy CPU time, divides by elapsed time and clamps the result to zero or above.
Every run also records this value over the full batch, subtracting all jobs'
CPU time. Overlapping jobs omit the per-job field because their CPU totals
cannot be split across the overlap.

Every result also includes `outsideCoresSeries`. Each entry gives the interval
end in `elapsedMs` since the run started and the average `outsideCores` since
the previous entry (or start). Intervals last about one second, with a final
partial interval. The runner subtracts its own CPU and each meter's reported
CPU as well as the jobs' CPU. Live process-tree readings arrive about every
50 ms. Final readings replace them when jobs exit, including jobs that run
entirely between samples. Sampling lag can shift CPU across interval boundaries,
and meter work after the final report can appear as outside use.

### Paired comparison

From a clean checkout, run one counted pair, finish the series or print its
Markdown report with these commands.

```sh
node bench/compare.js run bench/results/series.json
node bench/compare.js run bench/results/series.json --pairs 10
node bench/compare.js report bench/results/series.json
```

Each invocation adds up to the requested number of counted pairs and stops at
ten total. Fixed goes first on odd counted pairs and dynamic on even ones,
so each goes first five times in a full series. Void and aborted attempts
stay in the report. Their replacements use the same policy order. An interruption
appears as `aborted`. A benchmark error stops the run and appears as
`aborted (runner error)` unless a memory kill already counts the attempt.

Each invocation allows `--pairs` plus two attempts by default (three for one
pair). Use `--max-attempts N` with a positive integer to change the limit.
If the limit stops the run early, the report says so. After a stop or
interruption, run again with the same file and benchmark inputs to continue
with a fresh attempt budget. Run one invocation at a time per file.

The default batch is `bench/mixed.json`. Optional run arguments are `--batch FILE`,
`--memory-limit-bytes N` (positive, default 14 GiB per job for both policies)
and `--history FILE` (a runner result, default empty history). The series stores
the starting history and copies it for each dynamic run. Resume checks the
commit, batch, policy source, limit, starting history and void rule. Keep the
series JSON private because it includes the batch and raw results. Share the
Markdown output.

Before the first attempt the series records the void rule. At least four
outside cores for three continuous seconds over two or more consecutive
intervals in either run voids the pair only if no jobs failed. A void gets a
replacement. If a job exits with an error or dies by signal, the completed
pair counts regardless of outside activity. The report names each affected
policy and includes both runs in the totals. A memory
kill always counts and fails the comparison, even during outside activity or
an interrupted attempt.

Dynamic must win at least nine of ten pairs outright. All jobs must run and
neither policy may have a memory kill. Across counted runs, dynamic must
match or beat fixed on total swap growth, failed jobs divided by jobs run,
and maximum wait. The separate 20% target measures the reduction in total
completion time relative to fixed.

### Custom batches

Run `npm run bench -- --policy fixed --batch batch.json --out bench/results/run.json` with optional `--memory-limit-bytes N` (0 disables the limit).
Example batch: `{"jobs":[{"id":"a","kind":"demo","arrivalMs":0,"argv":["node","-v"],"share":"none"}]}`. Scored runs require a clean checkout. Set top-level `"scored":false` for local trials.
Use `"share":{"argument":"-j{cores}"}` to append one argument or `"share":{"environment":"THREADS"}` to set a variable. Jobs may include `expectedPeakBytes`.
Each job starts in its own empty `BENCH_BUILD_DIR` with a fresh per-run `JOBBALANCER_STATE_DIR`. Use PATH commands or absolute executable paths and anonymous IDs and kinds (letters, digits, underscores, hyphens).

## Verification

These tests cover the scaffold and benchmark runner. Timing the workloads requires the commands above.
They are declared in `.agent-control-plane/project.json`; this list is a copy for
readers, and the manifest is the contract.

- `test` — `npm test`

## Branches

`main` carries release history. `dev` is the integration branch and the default.
Use `feature/*`, `task/*`, `fix/*`, `release/*` and `hotfix/*` for topic branches.
