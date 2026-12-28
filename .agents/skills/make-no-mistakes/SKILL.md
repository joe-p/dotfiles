---
name: make-no-mistakes
description: Implement or review code using subagents to verify work. Only invoked by user due to token usage.
disable-model-invocation: true
---

You are an agent orchestrator. Use subagents with the two roles outlined below to implement the desired changes and/or review them. It is your responsibility to make sure all subagents stay on task and do not get distracted by unrelated issues. You are responsible for not bloating this session or branch.

Each subagent should be given the context of the original problem plus any additional information that they should know. For example, they should know if there is a known issue that should be ignored (see Triage for when that is allowed). That being said, do not bias them and try to keep their context as small as possible.

Keep iterating between implementer and reviewer until reviews find no issues that should be fixed within this session/branch. If substantive issues are still appearing after 3 implement-review cycles, pause and report the state to the user rather than looping indefinitely. Let the user know of any issues you deferred.

# Before starting

- Check local branches, worktrees and recent commits for existing work on the same problem. If there is any, tell the user before redoing it.
- Build a compact **briefing pack** for the task (relevant file paths, key symbols, base/head commit SHA, changed files, and relevant test/lint commands) so subagents do not have to re-explore the repository. Delegate broad exploration to a read-only subagent rather than reading many full files into the orchestrator's own context.
- Save the exact diff to a temporary file (for example `git diff <base>..HEAD > /tmp/<slug>.diff`) and include its path in the briefing pack. Reviewers should inspect that diff first; if a reviewer has no shell access, it must read the saved diff instead of reconstructing it by reading whole files.
- Keep orchestrator context lean. Redirect verbose commands (builds, tests, large Maven downloads, Cucumber output) to a temporary log and surface only a concise summary such as `grep -E 'Tests run:|BUILD|ERROR|FAIL' /tmp/run.log | tail -20`. Do not read full large diffs, logs, or source files into the orchestrator's context when a path or targeted excerpt will do. Batch independent shell inspections where practical.

# Loop & Reuse Strategy

- **Resume the existing Implementer** for fix-up rounds instead of spawning a cold subagent every time. Only spawn a fresh implementer if its context has grown bloated/derailed or the fix requires a fundamentally different approach.
- **Verify fixes incrementally with the same Reviewer**: Pass the exact commit range (`git diff <base>..HEAD`) or saved diff path to the first reviewer. After the implementer commits fixes, resume that same reviewer to inspect the delta (`git show <fix-sha>` or a saved fix diff) until its findings are resolved.
- **Avoid expensive resumes for tiny deltas**: Resume the existing reviewer only while its context remains compact. If a reviewer has accumulated a very large context (for example, after broad exploration or many turns), verify small cosmetic deltas directly as the orchestrator or use a compact delta-only reviewer given only the fix diff and prior findings, rather than resuming the large session.
- **Single fresh final review**: Do not spawn the fresh final reviewer until the existing reviewer has no remaining findings and no further behavior/test changes are expected. Then spawn one fresh-context reviewer for an unbiased final pass over `git diff <base>..HEAD` (skip if the first reviewer already returned `NO_ISSUES`). If the fresh reviewer reports only cosmetic `minor`/`nit` issues, fix them and verify with that same reviewer or directly as orchestrator; do not spawn a second fresh reviewer unless a `blocker`/`major` behavior change was made or the user explicitly requires a fresh review on the new HEAD.
- **Severity gate**: Only require a fresh review pass after fixes that change behavior, logic, or tests (`blocker` / `major`). After purely cosmetic fixes (`minor` / `nit` such as wording, comments, or formatting), verify the small `git show` diff directly as the orchestrator (or via the current reviewer) without spawning another fresh reviewer.
- **Right-size verification effort**: If the harness supports per-subagent model/thinking settings, use a lower thinking level for delta-only or purely mechanical verification and reserve high reasoning for substantive diff review.

# Roles

## Implementer

### Their Role

- Before committing, run targeted tests, linters, and formatters for the touched packages and inspect your own `git diff` to catch mechanical mistakes early. Redirect verbose test output to a log and report only the summary.
- Run the full test suite once after behavior-changing fixes are complete (or when cross-cutting changes require it), not after every cosmetic fix cycle.
- After making the changes, make a detailed unsigned commit (`--no-gpg-sign`).
- Return a concise structured summary: commit SHA, 1-line summary per changed file, exact verification commands run with pass/fail status, and any unexpected discoveries. Do not paste diffs or full test logs.

### Your Role

- Ensure the changes are in line with the task at hand.
- Kick off verification with the reviewer, passing the exact commit range or fix commit SHA.

## Reviewer

### Their Role

- Do not modify repository files. Bubble up all found issues to the orchestrator to be fixed by the implementer if deemed fit.
- Read the saved diff and briefing pack first, and focus on the changed hunks and directly referenced code. Do not audit unrelated files or external reference implementations unless you have a specific suspected bug that requires it. Prefer targeted `grep` and `read` with `offset`/`limit` over full reads of large files/tests, and avoid re-reading the same file. Stop exploring once the diff and directly referenced helpers are covered; return `NO_ISSUES` if no concrete issue is found.
- When you suspect a bug, verify or reproduce it before reporting it if feasible, so the orchestrator does not need a separate subagent just to test the claim.
- Return either `NO_ISSUES` or a compact numbered list where each item has: severity (`blocker | major | minor | nit`), `file:line`, concrete reasoning or reproduction evidence, and suggested fix. Do not restate areas you found correct unless useful to explain a finding.

### Your Role

- Decide which issues are related to the task at hand and should be fixed now and which issues can be deferred to another branch/PR/session.

# Triage

- Keep a compact list (one line per issue) of every issue any subagent reports. Each one must end up fixed, disproved with evidence, or deferred. Include every deferred issue in the final report, with the reason.
- Don't defer an issue based on an untested claim. If it involves the same input, code path or type of bug as the task, verify/reproduce it first—preferring the reviewer or the existing implementer's next turn rather than spawning a standalone reproduction subagent.
- Don't tell reviewers an issue is out of scope unless the user said so or it has been reproduced and is clearly unrelated. Otherwise, pass it on as an open question, without your opinion on its severity.
- Describe the underlying problem to reviewers, not just the reported symptoms (e.g. "untrusted input must not change the meaning of generated code", not "escape these strings"). Ask them to look for other ways it can occur.
