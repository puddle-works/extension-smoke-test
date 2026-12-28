# 0002: A trial uses the files of the given commit, not the working folder

## Status

Proposed, 2026-12-26. Spec b6557857, versions 1 and 2, lists this as
"Recommended choice T766-2 (a): a given commit is exported, so uncommitted edits
never affect a trial". The spec records no answer from Mark to T766-2. The
review of 941e7ff and ruling Y607 (a) kept the design; Mark's own words on it
are not on record here.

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
its contents, and reports any listed file whose print differs. A listed
untracked folder (`??`), such as a nested repository, and a listed submodule
have each file inside them printed the same way, less their `.git`. An ignored
folder (`!!`), such as an ignored worktree, is printed only as a folder. Status
looks into submodules whatever `.gitmodules` or the config says to ignore
(`--ignore-submodules=none`). Every `git status` and `git ls-files` it runs gets
`core.fsmonitor=false`, and each filter driver the checkout's config names gets
an empty `clean` and `process` and `required=false`, as in other @puddleworks
extensions, so these reads run no program the checkout configures. Only a driver
with a plain name (letters, digits, `.`, `_`, `+` and `-`) can be given an
override that names it exactly: git reads a `-c` setting only up to its first
`=`, and a name with other characters, such as U+2028 or a byte that isn't
UTF-8, can't be matched and written back exactly. For any other name, or no
name, the reads are not made and the check is inconclusive (a trial at a commit
is refused before anything runs). Tracked files marked assume-unchanged or
skip-worktree, which `git ls-files -v` shows and status never looks at, are
printed and compared the same way. When the files can't all be compared (more
than 10,000 listed, more than 128 MB of them, one that can't be read, or the
time is up), the check is inconclusive: the answer says the checkout could not
be checked, unless a change was seen anyway.

## Consequences

- Uncommitted edits never affect a trial at a commit.
- Files marked `export-ignore` are not in the copy, as with any `git archive`.
- Copying the commit runs the `smudge` filter drivers set in the checkout's own
  config, as `git archive` does. Global and system git config aren't read, so a
  driver set only there, as `git lfs install` does by default, doesn't run, and
  Git LFS files arrive as their small pointer files unless LFS was set up with
  `git lfs install --local`. Only the source check switches filter drivers off.
- A commit must be a full ID that the checkout has; a short or missing one is
  refused or fails the export, and nothing is run.
- Anything that writes into the checkout during a trial is reported as a change,
  even in a file that was already edited, untracked or ignored, or tracked and
  marked assume-unchanged or skip-worktree, inside an untracked nested
  repository or a submodule, or in a submodule set to be ignored.
- A write into the empty folder of a submodule that was never set up is not
  seen, because git status doesn't list it. A write inside an ignored folder is
  seen only when it changes the folder's own details.
- A submodule's own filter drivers, set in its own config, can still run when
  git status looks into it.
- A change inside `.git` that moves neither HEAD nor the status, such as a new
  hook or config entry, is not checked. This is a known limit, left as it is.
- A checkout with very many ignored files, such as a large `node_modules`, gets
  an inconclusive check rather than a slow one.
