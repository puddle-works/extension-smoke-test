# 0002: A trial uses the files of the given commit, not the working folder

## Status

Accepted (spec b6557857, versions 1 and 2, choice T766-2 (a)).

## Context

A trial is meant to say how an extension behaves at one commit. If it linked the
checkout as it is, uncommitted edits would decide the answer, and anything swamp
or the extension wrote while running would land in the checkout.

## Decision

When a full commit ID is given, the trial copies that commit's files with
`git archive` into its temporary folder and links the copy. Dependencies given
as checkouts are copied the same way. Git runs there with no system or user
config and with optional locks off, so even reading `git status` does not
rewrite the checkout's index. A checkout in a subfolder of a bigger repository
gets only that folder of the commit. With no commit, the folder is linked as it
is, which is what `run` has always done.

Before and after the trial it reads the checkout's HEAD and its whole
`git status`, ignored files included, and reports any difference. HEAD and
status alone miss a change to a file that status already listed before the trial
(an edited, untracked or ignored file stays listed the same way), so for each
listed file it also keeps its type, mode, size, modified time and the SHA-256 of
its contents, and reports any listed file whose print differs. A listed folder,
such as an untracked nested repository, has each file inside it printed the same
way, less its `.git`. Status looks into submodules whatever `.gitmodules` or the
config says to ignore (`--ignore-submodules=none`). Tracked files marked
assume-unchanged or skip-worktree, which `git ls-files -v` shows and status
never looks at, are printed and compared the same way. When the files can't all
be compared (more than 10,000 listed, more than 128 MB of them, one that can't
be read, or the time is up), the check is inconclusive: the answer says the
checkout could not be checked, unless a change was seen anyway.

## Consequences

- Uncommitted edits never affect a trial at a commit.
- Files marked `export-ignore` are not in the copy, as with any `git archive`.
- A commit must be a full ID that the checkout has; a short or missing one is
  refused or fails the export, and nothing is run.
- Anything that writes into the checkout during a trial is reported as a change,
  even in a file that was already edited, untracked or ignored, or tracked and
  marked assume-unchanged or skip-worktree, inside a nested repository or
  submodule, or in a submodule set to be ignored.
- The owner has accepted that a change inside `.git` that moves neither HEAD nor
  the status, such as a new hook or config entry, is not checked.
- A checkout with very many ignored files, such as a large `node_modules`, gets
  an inconclusive check rather than a slow one.
