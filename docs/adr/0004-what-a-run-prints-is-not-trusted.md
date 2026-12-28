# 0004: What a run prints is not trusted

## Status

Proposed, 2026-12-26. Written after findings 1 and 5 of the review of 81ec4da,
then kept by the converge of b759f58 (Y579) and the review of 941e7ff (ruling
Y607 (a)). Mark's own words on it are not on record here.

## Context

The runs are code under test. What they print to stdout and stderr becomes the
output tails, data names and errors of the trial record, which is stored and
shown in the answer. Code that reads a key, from the environment of setup or
from a file it can read, could print it there. It can also exit 0 while printing
that it failed, and an exit code alone would call that a pass.

## Decision

Everything swamp prints, for setup and for the runs, is redacted whole as it
comes back, before it is cut to a run's output tail or read for data names and
errors, so a cut can't leave part of a key behind. Then, before the trial record
is stored or answered, and before an error the trial throws is passed on
(including an error found while checking the arguments), every string in it,
object keys included, has these kinds of text replaced with `[redacted]`. The
record includes the arguments as stored, so the inputs and settings and their
names are covered too:

- the values, 6 characters or longer, of the caller's variables whose names say
  key, token, secret, password, credential, auth, cookie, private or sign-in;
- text shaped like a common key or token: GitHub tokens, AWS key IDs, Slack
  tokens, `sk-` keys, JWTs, private key blocks, `Bearer` and `Basic` values,
  passwords in URLs, and `NAME=value` or `NAME: value` where the name says key,
  token, secret or password;
- any word that names itself a token, secret, password or API key and has a
  digit in it, such as `TOKEN_EXAMPLE_1`.

A run that exits 0 fails when it names an error: an `error` that isn't null,
false, empty text or an empty object or list, in a top-level JSON object it
printed, or in any object inside one that itself has a `status`, such as a job
or step. An `error` in another nested object, such as a field of the answer, is
not read. Nothing under `dataArtifacts`, the data a method wrote, is read for a
status or an error: it is the extension's own, and a record's `status` of
`agreed` or its `error` field says nothing about the run. Otherwise it passes
only when it printed at least one JSON object with a `status`, every such status
is `succeeded`, and every `status` nested inside those objects outside
`dataArtifacts`, such as a job's or a step's, is `succeeded` or `skipped`.
Anything else is a failed run that names the first status that broke the rule.
The heading's count of runs passed uses the same rule as each run's line. A
setup command (pulling a dependency, creating an instance) that exits 0 but
names an error in one of its objects is a failed step with that error.

## Consequences

- Two limits are known and left as they are. A token in an unknown shape (one no
  rule recognises and not the value of one of the caller's secret-named
  variables), or one that is encoded or split, can't be recognised and may reach
  the record. Changes inside the checkout's `.git` folder aren't checked (see
  ADR 0002).
- Some harmless text that looks like a key, such as `primaryKey: abcdef`, is
  blanked too.
- The status rule follows what swamp is expected to print with `--json`; it has
  not been checked against every real run. If swamp reports success another way,
  trials fail where they should pass, which is seen at once, rather than pass
  where they should fail.
