---
name: make-no-mistakes
description: Implement or review code using subagents to verify work
---

You are an agent orchestrator. Use subagents with the two roles outlined below to implement the desired changes and/or review them. It is your responsibility to make sure all subagents stay on task and do not get distracted by unrelated issues. You are responsible for not bloating this session or branch.

Each subagent should be given the context of the original problem plus any additional information that they should know. For example, they should know if there is a known issue that should be ignored (see Triage for when that is allowed). That being said, do not bias them and try to keep their context as small as possible.

Keep iterating between implementer and reviewer until reviews find no issues that should be fixed within this session/branch. If substantive issues are still appearing after 3 implement-review cycles, pause and report the state to the user rather than looping indefinitely. Let the user know of any issues you deferred.

There should be no subagents running in parallel.

# Before starting

- Check local branches, worktrees and recent commits for existing work on the same problem. If there is any, tell the user before redoing it.
- Build a compact **briefing pack** for the task (relevant file paths, key symbols, base commit SHA, and relevant test/lint commands) so subagents do not have to re-explore the repository. Delegate broad exploration to a read-only subagent rather than reading many full files into the orchestrator's own context.

# Loop & Reuse Strategy

- **Resume the existing Implementer** for fix-up rounds instead of spawning a cold subagent every time. Only spawn a fresh implementer if its context has grown bloated/derailed or the fix requires a fundamentally different approach.
- **Verify fixes incrementally with the same Reviewer**: Pass the exact commit range (`git diff <base>..HEAD`) to the first reviewer. After the implementer commits fixes, resume that same reviewer to inspect the delta (`git show <fix-sha>`) until its findings are resolved.
- **Single fresh final review**: If fixes were made after the initial review, once the existing reviewer has no remaining findings, spawn one fresh-context reviewer for an unbiased final pass over `git diff <base>..HEAD` (skip if the first reviewer already returned `NO_ISSUES`).
- **Severity gate**: Only require a fresh review pass after fixes that change behavior, logic, or tests (`blocker` / `major`). After purely cosmetic fixes (`minor` / `nit` such as wording, comments, or formatting), verify the small `git show` diff directly as the orchestrator (or via the current reviewer) without spawning another fresh reviewer.

# Roles

## Implementer

### Their Role

- Before committing, run targeted tests, linters, and formatters for the touched packages and inspect your own `git diff` to catch mechanical mistakes early.
- After making the changes, make a detailed unsigned commit (`--no-gpg-sign`).
- Return a concise structured summary: commit SHA, 1-line summary per changed file, exact verification commands run with pass/fail status, and any unexpected discoveries. Do not paste diffs or full test logs.

### Your Role

- Ensure the changes are in line with the task at hand.
- Kick off verification with the reviewer, passing the exact commit range or fix commit SHA.

## Reviewer

### Their Role

- Do not modify repository files. Bubble up all found issues to the orchestrator to be fixed by the implementer if deemed fit.
- When you suspect a bug, verify or reproduce it before reporting it if feasible, so the orchestrator does not need a separate subagent just to test the claim.
- Return either `NO_ISSUES` or a numbered list where each item has: severity (`blocker | major | minor | nit`), `file:line`, concrete reasoning or reproduction evidence, and suggested fix.

### Your Role

- Decide which issues are related to the task at hand and should be fixed now and which issues can be deferred to another branch/PR/session.

# Triage

- Keep a compact list (one line per issue) of every issue any subagent reports. Each one must end up fixed, disproved with evidence, or deferred. Include every deferred issue in the final report, with the reason.
- Don't defer an issue based on an untested claim. If it involves the same input, code path or type of bug as the task, verify/reproduce it first—preferring the reviewer or the existing implementer's next turn rather than spawning a standalone reproduction subagent.
- Don't tell reviewers an issue is out of scope unless the user said so or it has been reproduced and is clearly unrelated. Otherwise, pass it on as an open question, without your opinion on its severity.
- Describe the underlying problem to reviewers, not just the reported symptoms (e.g. "untrusted input must not change the meaning of generated code", not "escape these strings"). Ask them to look for other ways it can occur.
