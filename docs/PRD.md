# JobBalancer — specification

## Goal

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

## Non-goals

- Anything the goal above does not name. A non-goal added later is a scope change and
  belongs in a decision record, not here.

## Acceptance

### Bootstrap scaffold

Every verification command below must pass at the exact head being judged.
A passing scaffold test only verifies the scaffold; it does not verify the planned product features.

- `test` — `npm test`

### Product completion

Product completion requires the seeded issues' acceptance criteria in their issue bodies
and milestone descriptions to be satisfied.
