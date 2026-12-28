# 0005: One time limit for the whole trial

## Status

Proposed, 2026-12-26. Written after findings 3 and 4 of the review of 81ec4da,
then kept by the converge of b759f58 (Y579) and the review of 941e7ff (ruling
Y607 (a)). Mark's own words on it are not on record here.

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
left. When it ends, its group is killed, so nothing it started in that group
lives on; a process it started in a session or process group of its own is not
reached by that kill (the cleanup's own stop and second look are in ADR 0007).
When the time runs out, its group is killed and our ends of its pipes are
closed, so a process it started that still holds them can't keep the call
waiting; the step says "not finished in time". When one of the two copying
processes can't start, the other's group is killed and it is waited for. Each
file the source check reads and hashes and each folder it walks are waited for
only for the time left. The extension's manifest and the files it lists are read
only when each is a regular file of at most 4 MB and all of them come to at most
16 MB, the same entry listed twice in one list being read once, so a pipe or a
device is never opened and every read ends, unless a file is swapped for one
just as it is opened. Each read takes at most the size the file was found at,
checked on the file opened. The input files of the runs are all written, each as
a new file, before any code under test runs, so nothing it plants can be where
one goes.

The cleanup parts (removing the workspace entry, removing the folder, checking
the source) are each tried whatever the others did. When the trial threw, the
error it throws afterwards keeps the first error and adds what the cleanup did:
that the folder was removed, or what was left, and how the source checkout was
left: unchanged, what changed, or why it could not be checked. A workspace list
that can't be read, or that lists the repo with no usable name, is a cleanup
problem, never a clean removal.

## Consequences

- A trial ends within its limit, plus making its folders, writing its input
  files (only the inputs given, into a fresh folder), reading at most 4 MB for
  each listed extension file and 16 MB for all of them, and deleting the folder.
- A file of the source check that was stopped waiting for may still finish in
  the background; its result is not used. Those files are regular files under
  the 128 MB cap, and each is read only up to the size it was found at, so that
  read ends, unless the file is swapped for a pipe just as it is opened.
- An extension whose manifest or a listed file is a pipe, a device, a link to
  one, or more than 4 MB fails its link step.
- With a very short limit the cleanup may run out of time; what is left is then
  named in the answer.
- The `run` method keeps its own limits; only its workspace entry removal
  changed: it now reports an unreadable list or a nameless entry, and its list
  and remove share one budget.
