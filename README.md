# Scratch-repo extension smoke and offline tests

Pull one swamp extension, or link a local checkout of one, into a throwaway
swamp repo, check that it installs, that each of its types can be created and
described and that each of its workflows validates, run only the methods listed
for it as safe, record each step as passed or failed, and remove the repo.

It can also try an extension at an exact commit, with its dependencies and a
list of method and workflow runs; see
[Trying an extension at an exact commit](#trying-an-extension-at-an-exact-commit).

## For the user

Your builder will give you a one-line command to run it. It asks for the values
below.

| What to enter                                                                                                                                                                                | Kind    | Default |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------- |
| The extension to pull from the registry, as owner/name with or without the @, such as puddleworks/harvester. Leave empty when path is given.                                                 | string  | empty   |
| The version to pull. Empty means the latest. Not used with path.                                                                                                                             | string  | empty   |
| A local checkout of an extension to test instead of pulling one. The checkout is only read. Not reachable from the recipe.                                                                   | string  | empty   |
| How long the whole run may take. Steps not finished by then are recorded as failed and the repo is still removed. The default fits the recipe's 10 seconds; give more for a large extension. | integer | `8`     |

**You get:** One record per run: the extension and the version tested, or the
checkout, and for each step its name, passed or failed, the time taken, and the
error when it failed, taken from the method summary for a method. The steps are
the pull or link, creating each type, describing each type, validating each
workflow, and each listed smoke method. A failed step does not stop the others,
unless the pull or link itself failed. The record also says whether the
throwaway repo was removed. The answer lists the steps and their errors, and
says "No smoke methods are listed for this extension." when there are none. An
extension that is not in the registry is answered "No such extension in the
registry."; a missing version of one that is there is a failed pull.

Or ask in Claude Code, where puddlerouter and its recipes are installed:

> smoke test puddleworks/harvester

The answer looks like this:

```text
@puddleworks/harvester 2026.12.18.5: all 5 steps passed in 6.6 s.
passed  pull  1.6 s
passed  create @puddleworks/harvester  0.6 s
passed  describe @puddleworks/harvester  0.7 s
passed  validate @puddleworks/harvester-weekly  0.6 s
passed  run report on @puddleworks/harvester  4.6 s
The throwaway repo was removed.
```

### What to know about the answer

- **Testing an extension loads its code on this computer, as you**, just as
  pulling it by hand does. Only test an extension you would install.
- For that reason the phrase tests only `@puddleworks` and `@swamp` extensions,
  and says so for any other name, without looking it up. It takes `owner/name`
  only; use the workflow for a longer name, such as `@swamp/aws/ec2`. The
  workflow and the `run` method take any extension. An extension's own
  dependencies are pulled with it, whoever published them.
- **Passed `create` does not mean set up.** swamp creates a behavior without its
  required settings. A listed method whose type needs settings fails, and the
  answer says why.
- Everything stops at the time limit, 8 seconds unless you give more. What was
  not finished is shown as failed, "not finished in time". That says nothing
  about the extension: run the workflow with a higher `limitSeconds`.
- A failed step doesn't stop the others, unless it is the pull or the link.
- Types and workflows that come from a dependency are not checked.
- A type must be written in its model file as text, or as a constant set to text
  in the same file. A file whose type is imported or put together is shown as
  failed, "its type could not be read", though swamp may load it. Unusual
  source, such as a quote inside a pattern, can lead to the same.
- A file that only adds to another type gets no step, and the answer says "Not
  checked". Vaults, datastores, drivers, reports, webhooks and apps get no step
  either; the answer doesn't name them.

### What it does and leaves behind

It makes a swamp repo in the system's temp folder, runs swamp in it, and deletes
it. `swamp repo init` also lists each repo in swamp's workspace list; that entry
is taken out again. If either can't be done, the answer says so. If swamp itself
is killed during a run, the folder, named `extension-smoke-test-...`, can stay
behind in the temp folder, and the steps then running go on to their own end,
with no time limit.

A checkout is only read. Its workflow files are copied into the throwaway repo,
because swamp doesn't load a linked checkout's `workflows/` folder. Its
dependencies are not pulled.

It calls no model. swamp uses its own sign-in, and none of its telemetry. The
`SWAMP_` environment variables that could point swamp at another repo, datastore
or server are not passed on; the rest of your environment is.

## Trying an extension at an exact commit

The `trial` method answers "does this extension, at this commit, do what I
expect?" without touching the checkout you are working in. You give it:

- the checkout's full path and a **full commit ID**. The files of that commit
  are copied out with `git archive` into a temporary folder, so edits you have
  not committed play no part. Leave the commit empty to use the folder exactly
  as it is on disk, edits and all;
- any **dependency extensions** it needs, each as another checkout with a full
  commit ID, or as a published extension with its version;
- the **instances** to make first: a name, a type and its settings;
- the **runs**, in order: a method of one of those instances, or a workflow,
  with its inputs. A workflow can be given a list of inputs and is then run once
  for each;
- optionally a folder of **stand-in programs** (for example a fake `gh`), which
  is put first on the PATH of the runs and nowhere else.

It runs nothing that isn't in that list. For each run it records the exit code,
how long it took, the last lines of what it printed (up to 20 lines and 2,000
characters, so a short output is kept whole) and the names of the data it wrote.
A run passes only when it exits 0, names no error, at least one JSON object it
prints has a `status`, every such status is `succeeded`, and every status inside
them, such as a job's or a step's, is `succeeded` or `skipped`. The data a
method wrote (swamp's `dataArtifacts`) is the extension's own and is never read
for a status or an error, so a record whose status is `agreed` is fine. At the
end it removes the temporary folder and the repo's entry in swamp's workspace
list, even when a run failed, and names anything it could not remove. Last, it
compares the checkout with how it was at the start: its HEAD, its `git status`
(ignored files and submodules included, whatever `.gitmodules` says), and the
contents and details of every file that status lists, every file inside an
untracked folder or a submodule it lists (such as a nested repository, less its
`.git`), and every tracked file marked assume-unchanged or skip-worktree. An
ignored folder, such as an ignored worktree, is compared as a folder, not file
by file. These reads run no program the checkout configures: its fsmonitor and
filter drivers are switched off for them. A filter driver whose name is empty or
has anything but letters, digits, `.`, `_`, `+` or `-` in it can't be switched
off, so the checkout isn't read at all: a trial at a commit is refused before
anything runs, and a trial of the folder as it is says the checkout could not be
checked.

A worked example. Save this as `trial.yaml`:

```yaml
path: /full/path/to/my-extension
commit: 3f2a9c1e5b7d4a6c8e0f1a2b3c4d5e6f7a8b9c0d
dependencies:
  - extension: puddleworks/harvester
    version: 2026.12.18.5
instances:
  - name: probe
    type: "@puddleworks/my-extension"
    settings:
      region: test
runs:
  - instance: probe
    method: report
    inputs:
      days: 7
  - workflow: "@puddleworks/my-extension-weekly"
    inputsList:
      - team: red
      - team: green
      - team: blue
binDir: /full/path/to/stand-ins
limitSeconds: 300
```

and run:

```bash
swamp behavior run extension-smoke-test-model trial --input-file trial.yaml
```

The answer looks like this:

```text
@puddleworks/my-extension 2026.12.26.1 at 3f2a9c1e…9c0d: 4 of 4 runs passed, in 41.2 s.
passed  pull @puddleworks/harvester@2026.12.18.5  2.1 s
passed  export /full/path/to/my-extension at 3f2a9c1e…9c0d  0.1 s
passed  link /full/path/to/my-extension  0.9 s
passed  create probe (@puddleworks/my-extension)  0.7 s
passed  method report on probe  exit 0, 5.3 s; data: report
passed  workflow @puddleworks/my-extension-weekly (input 1)  exit 0, 10.4 s; data: summary
passed  workflow @puddleworks/my-extension-weekly (input 2)  exit 0, 10.9 s; data: summary
passed  workflow @puddleworks/my-extension-weekly (input 3)  exit 0, 10.6 s; data: summary
The source checkout is unchanged: same HEAD, git status and listed files.
The temporary folder and its workspace entry were removed.
```

The full record, with each run's output tail, is the `trial` data of the
instance.

### What to know about a trial

- **Never put a secret in the inputs or settings.** The runs get them as you
  gave them.
- **Keys of known kinds are blanked in the record and the answer.** Everything
  swamp prints is blanked whole, before it is cut to a tail or read, so a cut
  can't keep part of a key. Before anything is stored or answered, every piece
  of text in the record (the inputs and settings you gave, their names, the
  output tails, data names and errors) and any error the trial ends with have
  these replaced with `[redacted]`: the values of your own key, token and
  password variables; text shaped like a GitHub, AWS, Slack or `sk-` key, a JWT
  or a private key; `Bearer …` and `Basic …` values; passwords in URLs;
  `NAME=value` where the name says key, token, secret or password; and any word
  that names itself a token, secret, password or API key and has a digit in it,
  such as `TOKEN_EXAMPLE_1`. **This is a known limit:** a token in a shape none
  of these rules recognises, or one that is split or encoded, can't be
  recognised and may reach the record. See
  [ADR 0004](docs/adr/0004-what-a-run-prints-is-not-trusted.md).
- **The runs get no keys or tokens.** Their environment keeps only where things
  are (HOME, the temp folder, swamp's own folders) and who you are, each only
  when its value has the expected shape, such as a full path, and doesn't look
  like a key. Their language is always `C.UTF-8` and their time zone always
  `UTC`, whatever yours are. Their PATH is yours less any folder whose name
  looks like a key, and a stand-in folder whose name looks like one is refused
  before anything runs. `SWAMP_API_KEY`, `GH_TOKEN`, cloud keys and everything
  else are left out. swamp still needs a sign-in to run at all, and finds the
  one saved by `swamp auth login`. If you are signed in only through
  `SWAMP_API_KEY`, the runs fail at swamp's account check. Making the repo and
  pulling published dependencies use your sign-in, as `run` does. See
  [ADR 0003](docs/adr/0003-what-the-trial-runs-get.md).
- **The extension's code runs as you.** It gets no keys, but it can read files
  you can. Only try code you would run yourself.
- A stand-in program never replaces swamp itself: swamp is found on your own
  PATH first.
- Files marked `export-ignore` in `.gitattributes` are left out of the copy, as
  `git archive` always does.
- Copying the commit runs the `smudge` filter drivers set in the checkout's own
  git config, as `git archive` always does. Your global and system git config
  aren't read, so files kept with Git LFS arrive as small pointer files unless
  LFS was set up in the checkout itself (`git lfs install --local`). Only the
  source check switches filter drivers off.
- Inputs are passed as they are: a `${{ ... }}` in a method's inputs is not
  evaluated. swamp does evaluate expressions in an instance's settings.
- A checkout in a subfolder of a bigger repository works: only that folder of
  the commit is copied.
- A failed setup step, such as a commit that isn't in the checkout, stops the
  trial before any run; the cleanup and the source check still happen.
- A run that exits 0 but names an error (an `error` other than null, false,
  empty text or an empty object or list, in a top-level object it prints or in
  an object that has its own status, such as a job or step), prints no status, a
  status other than `succeeded`, or a job or step status other than `succeeded`
  or `skipped`, has failed, and the count of runs passed agrees with each run's
  line. Nothing under `dataArtifacts` is read for this. A setup step that exits
  0 but names an error has failed too. This is how swamp is expected to answer;
  it hasn't been checked against every real run.
- If the source check can't compare the files (more than 10,000 listed, more
  than 128 MB, one it can't read, or out of time), the answer says the checkout
  could not be checked; but if it saw a change anyway, it says CHANGED.
- **This is a known limit:** changes inside the checkout's `.git` folder, such
  as a new hook or config entry, aren't checked. Only HEAD, the status and the
  files above are compared.
- A file written into the folder of a submodule that was never set up (its
  folder is empty and has no `.git`) isn't seen: git status doesn't list it.
- A submodule's own filter drivers, set in its own config, can still run when
  git status looks into it.
- The extension's manifest and each file it lists must be a regular file of at
  most 4 MB, and together they may come to at most 16 MB; the same entry listed
  twice in one list is read once. A pipe, a device or a link to one, a bigger
  file, or more in all, fails the link step without being read, unless something
  swaps the file just as it is opened.
- One limit, `limitSeconds` (default 600), covers the swamp commands, reading
  the checkout before and after, copying the commit, and reading the extension's
  manifest and files before it is linked. When it runs out, each git, tar and
  swamp process still running is killed together with everything it started in
  its own process group, and its output is no longer waited for, even when
  something it started in a session of its own still holds it. Killing the group
  doesn't reach a process that started a session or process group of its own
  (for example with `setsid`): see the cleanup below. The input files are all
  written before any code under test runs. The last part of the limit, up to 10
  seconds, is kept for the cleanup, and removing the workspace entry (listing
  and removing together) gets at most 2 seconds of it. Deleting the temporary
  folder is not bounded. If the cleanup fails or runs out of time, the answer
  names what was left behind, even when the trial itself ended in an error; that
  error also says how the source checkout was left. See
  [ADR 0005](docs/adr/0005-one-time-limit-for-the-whole-trial.md).
- Before the temporary folder is deleted, on Linux, the trial looks for
  processes still working inside it and stops them, even one in a session of its
  own. This is a best effort. It stops a process only when it can read that
  process's working folder and send it a signal, so a process that hides its
  working folder (for example one that made itself non-dumpable) or that it
  can't signal goes on running. It never stops itself. It also stops a shell of
  yours that you opened inside the folder. It needs the extension to be allowed
  to read `/proc` (in Deno, all permissions); without that, or on macOS, nothing
  is stopped. A folder a run left without write permission is given it back,
  never through a link, so it can be deleted. After deleting the folder the
  trial waits 0.15 seconds and looks again. If something has made the folder
  again, it tries once more; if it is back again, the answer says the folder is
  left and was made again, and the trial fails. Something that waits longer than
  that, or works outside the folder and makes it again later, isn't seen. See
  [ADR 0007](docs/adr/0007-cleanup-stops-what-works-in-the-folder.md).

## For the builder

First draft generated by puddleworks-factory from the app spec
`extension-smoke-test`. See [CLAUDE.md](CLAUDE.md) for the bounded purpose and
what is out of scope.

Spec:
[where it was agreed](http://127.0.0.1:3002/requests/8ea690d9-2b76-44da-9de1-48d5fbb9844b),
version 1, hash
`bc3cc2e154bd42d25310d8bc1522e40a67b3c6f7c10cb2a7c1ae89806b9a6847`.

The `trial` method comes from request b6557857 (#766, covering #755 and #758),
spec version 2, hash
`79e10b79e689ea940c5f8e94f19244efe571b3d32e9d07deda41c557c0835956`, copied in
`spec/requests/b6557857-9082-4be8-a8de-7f6d07d5e8ad/`. Its decisions are in
[docs/adr](docs/adr/).

- Extension: `@puddleworks/extension-smoke-test` in
  `extensions/models/extension_smoke_test.ts`
- Entry point: workflow `@puddleworks/extension-smoke-test` in
  `workflows/workflow-extension-smoke-test.yaml`
- Delivery method: `packaged_script`

The `trial` method runs `git` and `tar` to read the checkout and copy the
commit. Each call carries a quality-check acceptance that says why. Mark chose
to ship these three acceptances (Y984 (a)), and every version from 2026.12.28.1
has them. The ADR that explains them,
[ADR 0006](docs/adr/0006-trial-runs-git-and-tar.md), is still Proposed.

A model instance made by 2026.12.22.1 is upgraded to 2026.12.28.1, then to
2026.12.28.2, when it is next used. (2026.12.26.1 was built but never published,
so nothing needs to move from it.) Its settings and stored results stay as they
were: 2026.12.28.1 only added the `trial` method, and 2026.12.28.2 only changes
how the trial cleans up.

Create the model instance the workflow runs:

```bash
swamp model create @puddleworks/extension-smoke-test extension-smoke-test-model \
  --global-arg 'smokeMethods=[{"extension":"@puddleworks/harvester","type":"@puddleworks/harvester","method":"report","inputs":{}}]'
```

`smokeMethods` lists every method that may be run; nothing else ever is. Use
`[]` to run none. A method runs for real in the throwaway repo, so list only
methods that are safe to repeat: one that sends or changes something elsewhere
will do so each time. swamp evaluates any `${{ ... }}` in the setting when it
reads it.

Run it:

```bash
swamp workflow run @puddleworks/extension-smoke-test --input extension=puddleworks/harvester
swamp workflow run @puddleworks/extension-smoke-test --input path=/full/path/to/a/checkout --input limitSeconds=60
```

Test it:

```bash
DENO=$(swamp doctor extensions --json | jq -r '.denoPath')
$DENO check extensions/models/extension_smoke_test.ts
$DENO test --allow-read --allow-write --allow-run --allow-env extensions/models/
```

One test needs a file nobody can read. Run as root, including root inside
`unshare -r`, every file can be read, so that test is reported as ignored rather
than passed. Run the tests as an ordinary user to include it.

CI (`.github/workflows/ci.yml`) runs the tests and a publish dry run. The dry
run needs two repository secrets, `SWAMP_API_KEY` and `SWAMP_SIGNIN_TOKEN`:
`swamp auth token create` prints both.
