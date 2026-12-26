# 0004: What a run prints is not trusted

## Status

Accepted (review of 81ec4da, findings 1 and 5).

## Context

The runs are code under test. What they print to stdout and stderr becomes the
output tails, data names and errors of the trial record, which is stored and
shown in the answer. Code that reads a key, from the environment of setup or
from a file it can read, could print it there. It can also exit 0 while printing
that it failed, and an exit code alone would call that a pass.

## Decision

Before the trial record is stored or answered, and before an error the trial
throws is passed on, every string in it has two kinds of text replaced with
`[redacted]`:

- the values, 6 characters or longer, of the caller's variables whose names say
  key, token, secret, password, credential, auth, cookie, private or sign-in;
- text shaped like a common key or token: GitHub tokens, AWS key IDs, Slack
  tokens, `sk-` keys, JWTs, private key blocks, `Bearer` and `Basic` values,
  passwords in URLs, and `NAME=value` or `NAME: value` where the name says key,
  token, secret or password.

A run that exits 0 passes only when it printed at least one JSON object with a
`status`, and every such status is `succeeded`. No status, or any other status,
is a failed run that names what was reported. Setup commands are judged by their
exit code as before.

## Consequences

- A key of another shape, which the caller doesn't hold in a variable, can still
  reach the record. The README says not to rely on this.
- Some harmless text that looks like a key, such as `primaryKey: abcdef`, is
  blanked too.
- The status rule follows what swamp is expected to print with `--json`; it has
  not been checked against every real run. If swamp reports success another way,
  trials fail where they should pass, which is seen at once, rather than pass
  where they should fail.
