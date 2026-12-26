# 0004: What a run prints is not trusted

## Status

Accepted (review of 81ec4da, findings 1 and 5; converge of b759f58, Y579).

## Context

The runs are code under test. What they print to stdout and stderr becomes the
output tails, data names and errors of the trial record, which is stored and
shown in the answer. Code that reads a key, from the environment of setup or
from a file it can read, could print it there. It can also exit 0 while printing
that it failed, and an exit code alone would call that a pass.

## Decision

Before the trial record is stored or answered, and before an error the trial
throws is passed on (including an error found while checking the arguments),
every string in it, object keys included, has these kinds of text replaced with
`[redacted]`. The record includes the arguments as stored, so the inputs and
settings and their names are covered too:

- the values, 6 characters or longer, of the caller's variables whose names say
  key, token, secret, password, credential, auth, cookie, private or sign-in;
- text shaped like a common key or token: GitHub tokens, AWS key IDs, Slack
  tokens, `sk-` keys, JWTs, private key blocks, `Bearer` and `Basic` values,
  passwords in URLs, and `NAME=value` or `NAME: value` where the name says key,
  token, secret or password;
- any word that names itself a token, secret, password or API key and has a
  digit in it, such as `TOKEN_EXAMPLE_1`.

A run that exits 0 passes only when it printed at least one JSON object with a
`status`, every such status is `succeeded`, and every `status` nested inside
those objects, such as a job's or a step's, is `succeeded` or `skipped`.
Anything else is a failed run that names the first status that broke the rule.
The heading's count of runs passed uses the same rule as each run's line. Setup
commands are judged by their exit code as before.

## Consequences

- A token whose shape none of these rules recognises, and which is not the value
  of one of the caller's secret-named variables, or one that is split or
  encoded, can still reach the record.
- Some harmless text that looks like a key, such as `primaryKey: abcdef`, is
  blanked too.
- The status rule follows what swamp is expected to print with `--json`; it has
  not been checked against every real run. If swamp reports success another way,
  trials fail where they should pass, which is seen at once, rather than pass
  where they should fail.
