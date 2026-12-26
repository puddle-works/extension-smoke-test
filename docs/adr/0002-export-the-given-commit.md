# 0002: A trial uses the files of the given commit, not the working folder

## Status

Accepted (spec b6557857, version 1, choice T766-2 (a)).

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
`git status`, ignored files included, and reports any difference.

## Consequences

- Uncommitted edits never affect a trial at a commit.
- Files marked `export-ignore` are not in the copy, as with any `git archive`.
- A commit must be a full ID that the checkout has; a short or missing one is
  refused or fails the export, and nothing is run.
- Anything that writes into the checkout during a trial is reported as a change,
  even in an ignored file.
