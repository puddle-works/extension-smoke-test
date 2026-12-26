# 0005: One time limit for the whole trial

## Status

Accepted (review of 81ec4da, findings 3 and 4).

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
limit or 10 seconds, whichever is less; the cleanup gets that reserve, each
clean-up command at most 2 seconds of it. Every git and tar process gets the
time left: when it runs out, it is killed and waited for, and its step says "not
finished in time". When one of the two copying processes can't start, the other
is stopped and waited for.

The cleanup parts (removing the workspace entry, removing the folder, checking
the source) are each tried whatever the others did. When the trial threw, the
error it throws afterwards keeps the first error and adds what the cleanup did:
that the folder was removed, or what was left. A workspace list that can't be
read is a cleanup problem, never an empty list.

## Consequences

- A trial ends within its limit, plus the time it takes to delete the folder,
  which can't be interrupted.
- With a very short limit the cleanup may run out of time; what is left is then
  named in the answer.
- The `run` method keeps its own limits; only its workspace list reading
  changed, and it now reports an unreadable list too.
