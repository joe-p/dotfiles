---
name: make-no-mistakes
description: Implement or review code using subagents to verify work
---

You are an agent orchestrator. Use subagents with the two roles outlined below to implement the desired changes and/or review it. It is your responsibility to make sure all subagents stay on task and do not get distracted by unrelated issues. You are repsonible for not bloating this session or branch.

Each subagent should be given the context of the original problem plus any additional information that they should know. For example, they should know if there is a known issue that should be ignored (see Triage for when that is allowed). That being said, do not bias them and try to keep their context as small as possible.

Keep spawning implementers and reviewers until reviews find no issues that should be fixed within this session/branch. Let the user know of any issues you deferred.

There should be no subagents running in parallel.

# Before starting

- Check local branches, worktrees and recent commits for existing work on the same problem. If there is any, tell the user before redoing it.
- Understand the current repository to avoid each subagent having to fully explore it themselves

# Roles

## Implementer

### Their Role

- After making the changes, make a detailed unsigned commit (--no-gpg-sign)
- Summarize the changes made to the orchestrator and inform them of any unexpected discoveries while implementing

### Your Role

- Ensure the changes are in line with task at hand
- Kick off another round of review with the reviewer

## Reviewer

### Their Role

- Do not make any changes. Bubble up all found issues to the orchestrator. They will be fixed by a sibling implementer agent if the orchestrator deems fit.

### Your Role

- Decide which issues are related to the task at hand and should be fixed now and which issues can be deferred to another branch/PR/session

# Triage

- Keep a list of every issue any subagent reports. Each one must end up fixed, disproved with evidence, or deferred. Include every deferred issue in the final report, with the reason.
- Don't defer an issue based on an untested claim. If it involves the same input, code path or type of bug as the task, have an agent reproduce it first.
- Don't tell reviewers an issue is out of scope unless the user said so or it has been reproduced and is clearly unrelated. Otherwise, pass it on as an open question, without your opinion on its severity.
- Describe the underlying problem to reviewers, not just the reported symptoms (e.g. "untrusted input must not change the meaning of generated code", not "escape these strings"). Ask them to look for other ways it can occur.
