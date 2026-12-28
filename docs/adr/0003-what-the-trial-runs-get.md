# 0003: What environment the trial's runs get

## Status

Proposed, 2026-12-26. Spec b6557857 version 2 records Mark's answer to Y552 as
option (a), the option he was shown: "scratch runs may reuse the caller's saved
Swamp login, so methods that need the registry work, with no keys or tokens
placed in the environment".

## Context

The first spec said the scratch runs get no real credentials, and that the
caller's stand-in programs reach the scratch runs' PATH only. But swamp refuses
every command except signing in and help until it is signed in, either through
`SWAMP_API_KEY` in its environment or through the login that `swamp auth login`
saved in swamp's config folder. A run with no sign-in at all can't run anything.
Spec v2 settles it: scratch runs may use the caller's saved Swamp login, as
swamp itself reads it, but no key or token goes into their environment, inputs
or files.

## Decision

Option (a): the listed runs, and the creation of named instances, get a short
allowlisted environment: HOME, USER, LOGNAME, TMPDIR, NO_COLOR, SWAMP_HOME,
SWAMP_CONFIG_DIR, SWAMP_CLUB_URL, SWAMP_CA_CERT, XDG_CONFIG_HOME, XDG_CACHE_HOME
and DENO_DIR. Each is kept only when its value has that variable's shape (a full
path, a user name, a URL with no user, password or query) and is neither the
value of one of the caller's key, token or password variables nor shaped like a
key. The caller's LANG and `LC_` variables are never passed: the runs always get
`LANG=C.UTF-8`, so no locale value can carry a token. The caller's TZ is never
passed either: the runs always get `TZ=UTC`. Their PATH is the caller's PATH
less any folder that is one of those values or shaped like a key, with the
stand-in folder first; a stand-in folder whose path looks like a key is refused
before anything is made. They get no SWAMP_API_KEY, SWAMP_API_KEY_FILE,
SWAMP_SIGNIN_TOKEN, GH_TOKEN, cloud keys or anything else, so swamp passes its
account check only on the saved login. swamp itself is found on the caller's
PATH before the stand-ins are added, so a stand-in named `swamp` can't replace
it. Making the repo, pulling published dependencies, linking sources and
removing the workspace entry use the caller's environment, as `run` does.

The other options were (b), setup also gets the allowlisted environment, so
private dependency versions can't be pulled with a key-only sign-in, and (c), an
empty swamp config folder, under which every run fails at swamp's account check.

## Consequences

- No key or token is in the environment of the code under test.
- That code still runs as the caller and can read the caller's files, including
  swamp's saved login. This is what option (a) of Y552 allows, as spec v2
  records.
- A test (AC9) puts a made-up token in the caller's environment and checks that
  a run neither sees it nor loses the saved login.
- A caller signed in only through SWAMP_API_KEY, such as CI, gets runs that fail
  at swamp's account check, and the answer says so.
