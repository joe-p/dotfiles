---
name: review-loop
description: "Loop two-axis code review and fixes until Standards and Spec are clean."
disable-model-invocation: true
argument-hint: "[<fixed-point>] [spec path]"
---

# Review Loop

You are an orchestrator. `code-review` runs the two review axes as parallel fresh-context subagents; an Implementer subagent applies the fixes. The loop ends when both axes are clean or the cap is hit.

Keep your own context lean: save the diff to a file, redirect verbose output to logs, and pass context pointers instead of pasted content.

## Before the loop

If another skill pointed you at this file, use the `<base>`, spec source, briefing pack, and saved diff it passed, and derive only what is missing. Otherwise:

1. **Pin the fixed point `<base>`.** Whatever the user named. If they didn't, ask. Confirm it resolves with `git rev-parse`.
2. **Find the spec source.** Commit-message issue references, a path the user passed, a spec file under `docs/`, `specs/`, or `.scratch/` matching the branch or feature, or the user's request. Ask if none is found; if there is none, the Spec axis reports "no spec available".
3. **Find the standards sources.** Search the repo for `CODING_STANDARDS.md`, `CONTRIBUTING.md`, and other documented coding standards. `code-review` carries these plus its smell baseline; do not restate them here.
4. **Build the briefing pack** (e.g. `/tmp/<slug>-brief.md`): relevant file paths, key symbols, `<base>` and `HEAD` SHAs, changed files, spec and standards source paths, repo test/lint commands. Delegate broad exploration to a read-only subagent rather than reading many files yourself.
5. **Save the diff.** `git diff --merge-base <base> > /tmp/<slug>.diff`, plus untracked files (`git ls-files --others --exclude-standard`). Refresh both whenever the diff changes.

A bad ref or empty diff fails here, not inside the axis subagents.

## The loop

Repeat until the exit condition or the cap:

1. **Review.** Call `code-review` against `<base>`, giving both axes the briefing pack, the saved diff path, and the reviewer rules below. Never merge or rerank findings across axes.
2. **Triage.** Keep one line per finding: **fix**, **disprove** (with evidence), or **defer** (with a reason). Verify a suspected bug before deferring it as unrelated; if it shares the input, code path, or bug class with the change, reproduce it first. `code-review` baseline smells are judgement calls, not automatic blockers. Every deferred finding goes in the final report.
3. **Fix.**
   - Behaviour-changing, logic, or test findings → a fresh Implementer subagent (or resume the one from the previous round) applies them. Behaviour fixes go test-first via `tdd`. It runs targeted tests, linters, and formatters for touched packages, commits with `--no-gpg-sign`, and returns a compact summary: commit SHA, one line per changed file, exact verification commands with pass/fail, and unexpected discoveries. No pasted diffs or full logs.
   - Cosmetic findings → verify directly from `git show <sha>` without a fresh review.
   - A real bug that resists a first look → `diagnosing-bugs` owns the tight feedback loop, the fix, and the regression test.
   - An unclear domain term or name → consult `domain-modeling` and record the resolved term in `GLOSSARY.md`.
   - A structural finding outside this change's scope, or one with no correct seam → defer it to a follow-up and suggest `improve-codebase-architecture`.
4. **Verify incrementally.** After fixes commit, refresh the saved diff and resume only the axis reviewer(s) that reported findings, giving them the fix delta. Continue until their findings resolve.

**Cap:** after 3 implement-review cycles with substantive findings still appearing, pause and report state: remaining findings, deferred items, and what was tried.

## Reviewer rules

Include these in both axis subagent prompts, in addition to `code-review`'s axis brief:

- Read the saved diff and briefing pack first; focus on the changed hunks and directly referenced code. Do not modify repository files. Report findings to the orchestrator.
- Prefer targeted `grep` and `read` over full-file reads; stop exploring once the diff and directly referenced helpers are covered. Return `NO_ISSUES` when nothing concrete is found.
- Verify or reproduce a suspected bug before reporting it when feasible.
- Return `NO_ISSUES` or a numbered list: severity (`blocker | major | minor | nit`), `file:line`, the cited standard/smell or spec line, reasoning or reproduction evidence, and a suggested fix.

## Exit

1. Both axes report `NO_ISSUES`, or every remaining finding is fixed, disproved, or deferred with a reason.
2. Run **one fresh `code-review`** against `<base>` once reviewers have no remaining findings and no further behaviour or test changes are expected. Skip it if the initial review returned `NO_ISSUES` on both axes. Fix and verify a fresh pass that reports only cosmetic `minor`/`nit` findings directly; only a new `blocker`/`major` behaviour change earns another fresh pass.
3. Report the two axes separately under `## Standards` and `## Spec` (verbatim or lightly cleaned), with total findings per axis, the worst issue within each axis, and every deferred finding with its reason. If the same class of finding keeps recurring, suggest `retro`.
4. If the change goes to a PR, call `pr` for the body — the loop already produced its before/after evidence.
