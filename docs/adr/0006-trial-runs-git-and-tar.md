# 0006: The trial method runs git and tar

## Status

Proposed, 2026-12-28. On 28 December Mark answered "Rec" to Y938–Y996, so he
chose Y984 (a), the option he was shown: "(a) upgrade fix + accept 3
deno-command (trial.ts 262/596/612) with inline reasons + a Proposed ADR". So
the three acceptances are decided, and 2026.12.28.1 (dac7bb0) was published with
all three. This ADR, which explains them, stays Proposed: Mark's choice asked
for a Proposed ADR and did not accept it.

## Context

swamp's quality check warns about every subprocess an extension starts
(`deno-command`), and an extension can accept a warning with a
`// swamp-quality-ignore deno-command: <reason>` line above the call. The run
method already accepts the one call that starts swamp
(`extensions/models/_lib/command.ts`). The trial method, added in 2026.12.28.1,
also starts git and tar from `extensions/models/_lib/trial.ts`:

- `git`, to read the checkout's state before and after a trial (rev-parse,
  config, status, ls-files and cat-file), so a trial can say whether it left the
  checkout unchanged (ADR 0002);
- `git archive` and `tar`, to copy exactly the given commit into a folder of the
  trial's own (ADR 0002).

Without an acceptance for each, the quality check reports three unaccepted
warnings.

## Decision

Accept the three calls, each with a reason of at most 200 characters that says
why it needs a subprocess and how its arguments are kept safe:

- every git subcommand is fixed in trial.ts; the commit is checked as a full 40
  or 64 character ID, and filter driver names as plain words, before they are
  used;
- tar's arguments are fixed: extract from standard input into a folder the trial
  made inside its own temporary folder;
- `git archive`'s arguments are fixed except the tree, which is that checked
  commit plus the subfolder git itself reported;
- each call takes an argument array, never a shell, with a cleared environment;
  git also ignores system and global config.

## Consequences

- The quality check no longer warns about these three calls, so a reviewer reads
  the reasons instead.
- Any new subprocess in the trial method needs its own acceptance and reason.
- 2026.12.28.1 and later carry the three acceptances.
