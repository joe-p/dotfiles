---
name: worktree-issue-resolver
description: Resolves issues in isolated git worktrees using an implement-and-review subagent loop without committing changes. Use when the user provides Linear issues, GitHub issues, or task descriptions to implement and verify via fresh-context reviews.
---

# Worktree Issue Resolver

Resolve issues in isolated git worktrees by delegating implementation and iterative, fresh-context code reviews to subagents.

## Prerequisites & Pre-Flight

1. **Verify Issue Source:** Confirm the user has provided a source of issues to work on (e.g., Linear issue IDs, GitHub issue numbers/URLs, or a written description). If none was provided, stop and ask the user for one.
2. **Clarify Before Processing:** Review the issue(s) and workspace context. Before spawning any subagents or modifying files, ask the user any clarifying questions you have (e.g., ambiguous requirements, target base branch, or scope boundaries). Proceed only after questions are resolved.
3. **Model Inheritance:** All subagents MUST use the same model as the current session unless the user explicitly specifies otherwise.

## Global Constraints

Include these rules in every subagent prompt:

- **Do NOT commit any changes.** Leave all modifications uncommitted in the worktree for the user to inspect and commit manually.
- **Bubble up user decisions.** Subagents must not guess on product, architectural, or ambiguous decisions. If a subagent encounters a decision requiring user input, it must pause and report the question back to the top-level agent, which will ask the user and relay the answer.
- **Parallel Execution & Isolation Safety:** Inform every subagent that **multiple subagents may be running in parallel** across different worktrees in the same repository. Subagents MUST avoid shared mutable state:
  - **Avoid `git stash`:** The git stash list is shared across all worktrees in a repo; using `git stash` (push/pop/drop) risks colliding with or corrupting another subagent's work.
  - **Avoid shared scratch spaces:** Do not write to generic shared paths (e.g., `/tmp/test.log`, shared temp folders, or fixed test ports). Keep temporary files inside the assigned worktree (and clean them up if untracked/unneeded) or use uniquely scoped temp directories (e.g., via `mktemp -d` or prefixed with the branch/issue ID).

## Branch & Worktree Naming

Name both the branch and worktree according to the issue source:

| Issue Source | Naming Pattern | Example |
| :--- | :--- | :--- |
| **Linear** | `fix/PL-XX` or `feat/PL-XX` | `fix/PL-42`, `feat/PL-108` |
| **GitHub** | `fix/XXX` or `feat/XXX` | `fix/314`, `feat/89` |
| **No Tracker** | `fix/<short-summary>` or `feat/<short-summary>` | `fix/null-token-crash`, `feat/csv-export` |

Use `fix/` for bug fixes and `feat/` for new features or enhancements.

## Workflow

### 1. Implementation Subagent
Spawn a subagent (using the current session's model) with instructions to:
- Create a new git worktree and branch using the naming convention above.
- Implement the fix or feature inside that worktree.
- Run relevant tests/linters to verify the changes.
- Respect all **Global Constraints** (do not commit, bubble up user decisions, and assume parallel execution — no `git stash` and no shared scratch space collisions).
- Return a summary of changes made, files touched, test results, and any open questions requiring user input.

### 2. Fresh-Context Review Subagent
Once the implementation subagent completes, spawn a **new subagent with fresh context** (using the current session's model) pointed at the same worktree. Instruct it to:
- Inspect the uncommitted diff (`git status`, `git diff`) against the original issue requirements.
- Check for bugs, edge cases, regressions, style/lint issues, and missing tests.
- **Fix anything that needs it** directly in the worktree.
- Respect all **Global Constraints** (do not commit, bubble up user decisions, and assume parallel execution — no `git stash` and no shared scratch space collisions).
- Return one of three explicit verdicts:
  - **`APPROVED`**: No issues found and no further changes were needed.
  - **`CHANGES_MADE`**: Issues were found and fixed (include a summary of fixes).
  - **`NEEDS_USER_DECISION`**: A decision is required from the user (state the question clearly).

### 3. Review Loop
- If the review subagent returns **`NEEDS_USER_DECISION`**, bubble the question up to the user, then resume the review/fix cycle with the user's answer.
- If the review subagent returns **`CHANGES_MADE`**, repeat **Step 2** by spawning another subagent with fresh context to review the updated diff.
- Continue looping until a fresh-context review subagent returns **`APPROVED`**.

### 4. Final Report
Once approved, report back to the user with:
- The worktree path and branch name.
- A concise summary of the final implementation and any fixes made during review.
- Confirmation that all changes remain **uncommitted** and ready for manual review.
