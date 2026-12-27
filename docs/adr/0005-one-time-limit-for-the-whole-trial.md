# 0005: One time limit for the whole trial

## Status

Accepted (review of 81ec4da, findings 3 and 4; converge of b759f58, Y579).

## Context

`limitSeconds` used to cover only the swamp commands. Reading the checkout's
state before and after, and copying the commit with `git archive` and `tar`, had
no limit, so a hung git could keep a trial going for ever. A failure to start
`tar` also left `git archive` running unwaited. And when the trial itself threw
an error, the cleanup still ran but what it could not remove was lost with the
error, while an unreadable workspace list was taken as empty and reported as a
clean removal.

## Decision

The limit starts when the trial starts and covers everything. The work stops
when all but a reserve of the limit is used, the reserve being a quarter of the
limit or 10 seconds, whichever is less; the cleanup gets that reserve. Removing
the workspace entry, listing and removing together, gets at most 2 seconds of
it, and each command only what is left of those.

Every git and tar process runs in a process group of its own and gets the time
left. When it ends, its group is killed, so nothing it started lives on. When
the time runs out, its group is killed and our ends of its pipes are closed, so
a process it started that still holds them can't keep the call waiting; the step
says "not finished in time". When one of the two copying processes can't start,
the other's group is killed and it is waited for. Each file the source check
reads and hashes, each folder it walks, and reading the extension's manifest and
files before linking it, are waited for only for the time left; a link step that
runs out of time fails with "not finished in time".

The cleanup parts (removing the workspace entry, removing the folder, checking
the source) are each tried whatever the others did. When the trial threw, the
error it throws afterwards keeps the first error and adds what the cleanup did:
that the folder was removed, or what was left, and how the source checkout was
left: unchanged, what changed, or why it could not be checked. A workspace list
that can't be read, or that lists the repo with no usable name, is a cleanup
problem, never a clean removal.

## Consequences

- A trial ends within its limit, plus the time of a few small file operations
  that can't be interrupted: making its folders, writing the input files and
  deleting the folder.
- A file read that was stopped waiting for, by the source check or before a
  link, may still finish in the background; its result is not used.
- With a very short limit the cleanup may run out of time; what is left is then
  named in the answer.
- The `run` method keeps its own limits; only its workspace entry removal
  changed: it now reports an unreadable list or a nameless entry, and its list
  and remove share one budget.
