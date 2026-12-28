# 0001: One new version of extension-smoke-test covers #755, #758 and #766

## Status

Proposed, 2026-12-26. Spec b6557857, versions 1 and 2, lists this as
"Recommended choice T766-1 (a): one new version of extension-smoke-test covers
#755, #758 and #766, and #755 and #758 are closed as its duplicates". The spec
records no answer from Mark to T766-1.

## Context

Three requests, #755, #758 and #766, asked for the same thing: try an extension
at an exact commit, with its dependency extensions, named instances and several
runs, then clean up and check the source was left alone. extension-smoke-test
already makes a throwaway swamp repo, links a checkout, runs listed methods and
removes the repo afterwards. Three separate extensions would each have to do all
of that again.

## Decision

One new version of `@puddleworks/extension-smoke-test` adds a `trial` method
next to `run` and `runFromPhrase`. It reuses their throwaway repo, workspace
cleanup and folder removal. `run` and `runFromPhrase` keep their arguments,
their answers and their tests unchanged. The trial writes its own `trial`
record. #755 and #758 are closed as duplicates of #766.

## Consequences

- People who use `run` see no change.
- The package now has two shapes of answer: the smoke `result` and the `trial`
  record.
- Changes to the shared repo and cleanup code affect both methods, and both test
  suites cover it.
