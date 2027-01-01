---
name: tdd-loop
description: "Build a task with test-driven development, then converge it with the review loop."
disable-model-invocation: true
argument-hint: "<task or ticket>"
---

# TDD Loop

Build the task test-first, then hand it to `review-loop` to converge. Delegate implementation to an Implementer subagent and keep your own context lean: save the diff to a file, redirect verbose output to logs, and pass context pointers instead of pasted content.

## Before building

1. **Existing work.** Check local branches, worktrees, and recent commits on this task. If work exists, tell the user before redoing it.
2. **Task and base.** If the user passed a ticket, fetch its title and spec and state the title. Pin `<base>` at the pre-task commit or branch.
3. **Agree the seams.** Following `tdd`, agree the seams under test with the user once for this task — each with a one-line note on what it catches and misses. No test is written at an unconfirmed seam. When the interface shape is in question, consult `codebase-design` vocabulary. This is the once-per-task checkpoint; the build loop does not stop on it again.

## The build loop

Hand the task to an Implementer subagent (fresh context). It calls `tdd` and builds vertically: one red-green slice at a time, no speculative code. Before committing it runs targeted tests, linters, and formatters for the touched packages and inspects its own `git diff`. It commits with `--no-gpg-sign` and returns a compact summary: commit SHA, one line per changed file, exact verification commands with pass/fail, and unexpected discoveries. No pasted diffs or full logs.

Detours:

- **Unexplained red** → `diagnosing-bugs` owns the tight feedback loop, the fix, and the regression test; once green, return to `tdd`.
- **Unclear domain term or name** → consult `domain-modeling` and record the resolved term in `GLOSSARY.md`.
- **Structural finding outside this task** (no correct seam, Shotgun Surgery, Feature Envy across the codebase) → defer it and suggest `improve-codebase-architecture`.
- **Refactoring** is not part of `tdd`'s loop; findings-driven refactors belong to `review-loop`'s fix rounds.

**Completion criterion:** every slice the agreed seams call for is built, tests pass, and the work is committed.

## Hand off to review

Read `../review-loop/SKILL.md` and follow it against `<base>`, passing the briefing material you already have: base SHA, ticket/spec source, briefing pack path, and saved diff path. `review-loop` owns triage, fix rounds, the cap, and the final two-axis report. Relay its report to the user, and call `pr` if the work goes to a PR.

If the task spans several tickets, run build then `review-loop` per ticket, pinning `<base>` at that ticket's pre-build commit.
