# 0007. The cleanup stops what works in the folder, and looks again

## Status

Proposed. Written for 2026.12.28.2 after the acceptance test of dac7bb0 found
AC5 failing for a read-only folder and for a process in a session of its own.
Mark has not answered it.

## Context

The trial makes one temporary folder, runs the listed methods and workflows in a
swamp repo inside it, and deletes it at the end. The acceptance test of
2026.12.28.1 found two ways the folder could outlive the trial:

- A run that leaves a folder without write permission (for example
  `chmod
  0500`) makes the delete fail with "Permission denied" for an ordinary
  user. The folder stayed, and the trial could only report it as left. Root can
  delete it anyway, so tests run as root don't see this.
- A process a run starts in a session of its own (`setsid`) isn't in any process
  group the trial kills (ADR 0005). It went on running after the trial, made the
  folder again, and the record still said the folder was removed.

Containing such a process fully would need a PID namespace or a cgroup, which
the trial can't make from inside swamp without starting a new program.

## Decision

- **Write permission is given back before the delete is tried again.** When the
  delete fails with a permission error, every folder under the temporary folder
  gets owner read, write and search permission (`0700`), then the delete is
  tried again. Each folder is checked with `lstat` first, and only real folders
  are changed or entered, so a link to a folder outside is never followed and
  its mode is never changed.
- **What still works in the folder is stopped, as far as the trial can see it.**
  Before each delete, the trial reads `/proc` and sends `SIGKILL` to each
  process whose working folder it can read and finds to be the temporary folder
  or inside it. This reaches a process in a session of its own. The scan is a
  best effort and skips three cases:
  - the trial's own process;
  - a process whose working folder can't be read. Even with all permissions, a
    same-user process that made itself non-dumpable (`PR_SET_DUMPABLE=0`) is
    listed in `/proc`, but reading its working folder is refused;
  - a process the signal can't reach, such as one of another user.

  The folder is new, private (mode 0700) and has a random name, so a process
  working there is almost always one its runs started. Any other process of the
  same user working there, such as a shell someone opened inside the folder, is
  killed too when the scan can see it. Deno lets code read `/proc` only with all
  permissions; on Linux without them, and on macOS, nothing is found and nothing
  is killed.
- **The trial looks again.** After the folder is deleted it waits 0.15 seconds
  and checks that the folder is still gone. If it is back, it stops what works
  in it and deletes it once more, then waits and checks again. If it is back a
  second time, the record says the folder is left: "it was made again after it
  was removed, by something the runs started that the trial can't stop", so
  `folderRemoved` is false and the trial fails.

## Consequences

- A run that leaves read-only folders no longer leaves the temporary folder
  behind.
- A process working in the folder is stopped where `/proc` can be read, unless
  it is one of the three cases above; such a process goes on running, and if it
  makes the folder again within the second look, the trial reports it. One that
  works elsewhere, such as from `/`, and makes the folder again is reported, not
  stopped. It goes on running after the trial.
- A process that waits longer than the check, or makes something else outside
  the folder, isn't seen. The record can then say the folder was removed when
  something made it again later.
- Every trial's cleanup takes at least 0.15 seconds longer.
- The process scan is on Linux only and needs no new program, so the quality
  acceptances in ADR 0006 are unchanged.
