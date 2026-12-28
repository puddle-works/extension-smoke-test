/**
 * One trial: an extension at an exact commit, with its dependency extensions,
 * in a throwaway swamp repo; named instances made, the listed methods and
 * workflows run with their inputs, each run recorded; then the folder and its
 * workspace entry removed and the source checkout checked unchanged.
 *
 * @module
 */
import type { Swamp, SwampResult } from "./command.ts";
import { extensionName, readAtMost, readContents } from "./extension.ts";
import { looksSecret, secretValues } from "./redact.ts";
import {
  errorOf,
  LATE,
  objects,
  removeFolder,
  Run,
  type Step,
} from "./smoke.ts";

/** What a setup step does. */
export type SetupKind = "export" | "pull" | "link" | "create";

/** A dependency extension: a checkout at a commit, or a published version. */
export type Dependency =
  | { path: string; commit: string }
  | { extension: string; version: string };

/** A named instance and its settings. */
export interface Instance {
  name: string;
  type: string;
  settings: Record<string, unknown>;
}

/** One listed run: a method of an instance, or a workflow, with its inputs. */
export interface RunSpec {
  /** The method to run, or "" for a workflow. */
  method: string;
  /** The workflow to run, or "" for a method. */
  workflow: string;
  /** The instance whose method runs; "" for a workflow. */
  instance: string;
  /** The inputs of one run. */
  inputs: Record<string, unknown>;
  /** One run for each of these inputs, in place of `inputs`. */
  inputsList: Record<string, unknown>[];
}

/** What to try. */
export interface TrialSpec {
  /** The source checkout, a full path. */
  path: string;
  /** A full commit ID, or "" to link the folder as it is. */
  commit: string;
  dependencies: Dependency[];
  instances: Instance[];
  runs: RunSpec[];
  limitSeconds: number;
}

/** How one run went. */
export interface RunRecord {
  kind: "method" | "workflow";
  /** `METHOD on INSTANCE`, or the workflow's name. */
  name: string;
  /** Which of its inputs, counting from 1, when it ran over a list; else null. */
  input: number | null;
  /** The exit code; null when it was stopped or could not start. */
  exitCode: number | null;
  seconds: number;
  /** The last lines of what it printed. */
  outputTail: string;
  /** The names of the data it wrote. */
  dataNames: string[];
  /** Why it failed; null when it passed. */
  error: string | null;
}

/** Whether a run passed: it exited 0 and nothing it printed says otherwise. */
export const runPassed = (r: RunRecord): boolean =>
  r.exitCode === 0 && r.error === null;

/** The source checkout before and after. */
export interface SourceCheck {
  /** HEAD before and after; null when it could not be read. */
  headBefore: string | null;
  headAfter: string | null;
  /** Whether HEAD and git status are the same; null when they can't be read. */
  unchanged: boolean | null;
  /** What changed, or why it could not be checked. */
  changes: string[];
}

/** One trial. */
export interface Trial {
  /** The extension tried, as `@owner/name`, from its manifest. */
  extension: string;
  version: string;
  path: string;
  commit: string | null;
  seconds: number;
  /** Exporting, linking, pulling and creating instances. */
  setup: Step<SetupKind>[];
  runs: RunRecord[];
  source: SourceCheck;
  /** Whether the temporary folder is gone. */
  folderRemoved: boolean;
  /** What could not be cleaned up, with the folder left behind. */
  problems: string[];
}

/** What a trial reaches the outside world through. */
export interface TrialDeps {
  /** Swamp for setting up and removing the repo, as `run` uses it. */
  swamp: Swamp;
  /** Swamp for the listed runs and instances: no credentials, stand-ins first. */
  scratch: Swamp;
  /** Makes an empty folder under the system temp folder; its real path. */
  makeTempDir: () => Promise<string>;
}

/** The most lines and characters of output kept for one run. */
export const TAIL_LINES = 20;
export const TAIL_CHARS = 2_000;

/** A full commit ID: SHA-1 or SHA-256. */
export const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const FULL_PATH = /^\/[^\0\n]*$/;
/** The one locale the runs get, whatever the caller's is. */
export const SCRATCH_LANG = "C.UTF-8";
/** The one time zone the runs get, whatever the caller's is. */
export const SCRATCH_TZ = "UTC";

/**
 * The variables the listed runs keep, each with the values it may have: where
 * things are and who is running. No key, token or password: swamp passes its
 * account check on the saved login in its config folder. The language and
 * time zone are never the caller's: the runs always get {@link SCRATCH_LANG}
 * and {@link SCRATCH_TZ}.
 */
const SCRATCH_KEPT: Record<string, RegExp> = {
  HOME: FULL_PATH,
  USER: /^[A-Za-z_][\w.-]{0,31}$/,
  LOGNAME: /^[A-Za-z_][\w.-]{0,31}$/,
  TMPDIR: FULL_PATH,
  NO_COLOR: /^\w{0,8}$/,
  SWAMP_HOME: FULL_PATH,
  SWAMP_CONFIG_DIR: FULL_PATH,
  SWAMP_CLUB_URL: /^https?:\/\/[^\s@?#]+$/,
  SWAMP_CA_CERT: FULL_PATH,
  XDG_CONFIG_HOME: FULL_PATH,
  XDG_CACHE_HOME: FULL_PATH,
  DENO_DIR: FULL_PATH,
};

/**
 * The environment of the listed runs: only the variables in
 * {@link SCRATCH_KEPT} whose values have the shape it gives and are neither
 * one of the caller's secrets nor shaped like a key, the fixed locale, and the
 * PATH, less any folder that looks like a key, with the caller's stand-in
 * folder first. The stand-in folder is checked before the trial starts.
 */
export function scratchEnv(
  env: Record<string, string>,
  binDir: string,
): Record<string, string> {
  const secrets = secretValues(env);
  const kept = Object.fromEntries(
    Object.entries(env).filter(([k, v]) =>
      Object.hasOwn(SCRATCH_KEPT, k) && SCRATCH_KEPT[k].test(v) &&
      !looksSecret(v, secrets)
    ),
  );
  const path = (env.PATH ?? "").split(":")
    .filter((dir) => dir && !looksSecret(dir, secrets)).join(":");
  return {
    ...kept,
    LANG: SCRATCH_LANG,
    TZ: SCRATCH_TZ,
    PATH: binDir ? (path ? `${binDir}:${path}` : binDir) : path,
  };
}

/** The full path of a program on this PATH, or null. */
export async function which(
  program: string,
  path: string,
): Promise<string | null> {
  for (const dir of path.split(":")) {
    if (!dir.startsWith("/")) continue;
    try {
      const info = await Deno.stat(`${dir}/${program}`);
      if (info.isFile && ((info.mode ?? 0o111) & 0o111)) {
        return `${dir}/${program}`;
      }
    } catch {
      // Not here.
    }
  }
  return null;
}

/**
 * Git, reading only: no config but the repo's own, and no optional locks, so
 * `git status` doesn't rewrite the index of the checkout it looks at.
 */
const GIT_ENV = () => ({
  PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
});

/**
 * Best effort: sends SIGKILL to each process whose working folder, read from
 * /proc, is `dir` or in it, so on Linux only (and in Deno only with all
 * permissions); elsewhere none is found. It skips the trial's own process,
 * any process whose working folder can't be read (such as a non-dumpable
 * one) and any process it can't signal; those go on running. `dir` is new,
 * private and randomly named, so a match is almost always a process the runs
 * started, but a same-user shell opened inside it is killed too. This reaches
 * a process that moved to a session or process group of its own, which
 * killing a process group doesn't reach.
 */
async function killWorkingIn(dir: string): Promise<void> {
  const pids: number[] = [];
  try {
    for await (const e of Deno.readDir("/proc")) {
      if (/^\d+$/.test(e.name) && Number(e.name) !== Deno.pid) {
        pids.push(Number(e.name));
      }
    }
  } catch {
    return;
  }
  for (const pid of pids) {
    const cwd = await Deno.readLink(`/proc/${pid}/cwd`).catch(() => null);
    // A folder deleted under it is shown with " (deleted)" after its path.
    const at = cwd?.replace(/ \(deleted\)$/, "");
    if (at === undefined || !`${at}/`.startsWith(`${dir}/`)) continue;
    try {
      Deno.kill(pid, "SIGKILL");
    } catch {
      // Gone already, or not ours.
    }
  }
}

/** How long the cleanup waits to see whether the folder is made again. */
const AGAIN_MS = 150;

const exists = (path: string) => Deno.lstat(path).then(() => true, () => false);

/**
 * Removes the trial's folder: first stopping what works in it, then
 * checking, after a short wait, that nothing made it again. What went
 * wrong, or null.
 */
async function removeTrialFolder(temp: string): Promise<string | null> {
  for (let tries = 1;; tries++) {
    await killWorkingIn(temp);
    const why = await removeFolder(temp);
    if (why) return why;
    await new Promise((go) => setTimeout(go, AGAIN_MS));
    if (!(await exists(temp))) return null;
    if (tries === 2) {
      return "it was made again after it was removed, by something the runs started that the trial can't stop";
    }
  }
}

/** Kills a process group started detached; nothing happens when it's gone. */
function killGroup(pid: number) {
  try {
    // Minus its id: the group, so the process and everything it started.
    Deno.kill(-pid, "SIGKILL");
  } catch {
    // Nothing of it is left.
  }
}

/** Reads a stream to its end, unless cancelled first; cancelling closes our end. */
function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let got = "";
  const text = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        got += decoder.decode(value, { stream: true });
      }
    } catch {
      // Cancelled, or the process went away.
    }
    return got + decoder.decode();
  })();
  return { text, cancel: () => reader.cancel().catch(() => {}) };
}

/**
 * Runs git in a process group of its own until `until`. Then, or when git
 * ends, the whole group is killed; at `until` our ends of its pipes are closed
 * too, so nothing it started can hold the call open.
 */
async function git(
  cwd: string,
  until: number,
  ...args: string[]
): Promise<{ ok: boolean; out: string; err: string }> {
  const left = until - Date.now();
  if (left <= 0) return { ok: false, out: "", err: LATE };
  let child: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: reading the checkout's state needs git; every subcommand is fixed here, commit and filter driver names are checked first, arguments are an array, never a shell, and system and global config are off
    child = new Deno.Command("git", {
      args,
      cwd,
      clearEnv: true,
      env: GIT_ENV(),
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      detached: true,
    }).spawn();
  } catch (error) {
    return { ok: false, out: "", err: message(error) };
  }
  const out = collect(child.stdout);
  const err = collect(child.stderr);
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    killGroup(child.pid);
    out.cancel();
    err.cancel();
  }, left);
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.status.then((s) => {
        // What it started could hold the pipes open.
        killGroup(child.pid);
        return s;
      }),
      out.text,
      err.text,
    ]);
    if (late) return { ok: false, out: "", err: LATE };
    return { ok: status.success, out: stdout, err: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
}

/** What a step that ran out of time gives in place of its value. */
const OUT_OF_TIME = Symbol("out of time");

/** The value, or {@link OUT_OF_TIME} if it isn't there by `until`. */
async function within<T>(
  work: Promise<T>,
  until: number,
): Promise<T | typeof OUT_OF_TIME> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof OUT_OF_TIME>((resolve) => {
    timer = setTimeout(
      () => resolve(OUT_OF_TIME),
      Math.max(0, until - Date.now()),
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The most files, and bytes, of the listed files whose contents are compared. */
export const MOST_FILES = 10_000;
export const MOST_BYTES = 128 * 1024 * 1024;

/** A checkout's HEAD, its whole status, and a print of each file it lists. */
interface State {
  head: string;
  status: string[];
  /** Each listed file's type, mode, size, time and contents, or why not. */
  prints: Map<string, string> | string;
}

/**
 * Prints of the files git status lists, which are the files whose changes
 * status alone can't see: already changed, untracked or ignored. A listed
 * folder in `walk` also has each file under it printed.
 */
async function prints(
  top: string,
  paths: string[],
  walk: Set<string>,
  until: number,
): Promise<Map<string, string> | string> {
  if (paths.length > MOST_FILES) {
    return `it lists more than ${MOST_FILES} files`;
  }
  const found = new Map<string, string>();
  let bytes = 0;
  /** One file's print, "missing", or why it can't be printed. */
  const look = async (p: string): Promise<{ print: string } | string> => {
    const at = `${top}/${p.replace(/\/$/, "")}`;
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(at);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return { print: "missing" };
      return `${p} can't be read: ${message(error)}`;
    }
    let print = [
      info.isFile ? "file" : info.isDirectory ? "folder" : "link",
      info.mode,
      info.size,
      info.mtime?.getTime(),
    ].join(" ");
    try {
      if (info.isSymlink) print += ` ${await Deno.readLink(at)}`;
      else if (info.isFile) {
        bytes += info.size;
        if (bytes > MOST_BYTES) {
          return `its files are more than ${MOST_BYTES} bytes`;
        }
        // At most the size it was found at, read from the file opened.
        const sum = await crypto.subtle.digest(
          "SHA-256",
          await readAtMost(at, p, info.size),
        );
        print += ` ${
          [...new Uint8Array(sum)].map((x) => x.toString(16).padStart(2, "0"))
            .join("")
        }`;
      }
    } catch (error) {
      return `${p} can't be read: ${message(error)}`;
    }
    return { print };
  };
  /**
   * The files under a listed folder, such as a nested repository or a
   * submodule, whose own files git status doesn't list; `.git` left out.
   */
  const under = async (p: string): Promise<string[] | string> => {
    const files: string[] = [];
    const walk = async (rel: string) => {
      for await (const e of Deno.readDir(`${top}/${rel}`)) {
        if (e.name === ".git") continue;
        const sub = `${rel}/${e.name}`;
        if (e.isDirectory) await walk(sub);
        else files.push(sub);
        if (files.length > MOST_FILES) throw new Error("too many");
      }
    };
    try {
      await walk(p.replace(/\/$/, ""));
    } catch (error) {
      return files.length > MOST_FILES
        ? `it lists more than ${MOST_FILES} files`
        : `${p} can't be read: ${message(error)}`;
    }
    return files;
  };
  const queue = [...paths];
  while (queue.length) {
    const p = queue.shift()!;
    // Each file, its read and its hash included, only for the time left.
    const got = await within(look(p), until);
    if (got === OUT_OF_TIME) return LATE;
    if (typeof got === "string") return got;
    found.set(p, got.print);
    if (got.print.startsWith("folder ") && walk.has(p)) {
      const files = await within(under(p), until);
      if (files === OUT_OF_TIME) return LATE;
      if (typeof files === "string") return files;
      queue.push(...files);
      if (found.size + queue.length > MOST_FILES) {
        return `it lists more than ${MOST_FILES} files`;
      }
    }
  }
  return found;
}

/** HEAD, the whole status, ignored files included, and the listed files' prints. */
async function state(path: string, until: number): Promise<State | string> {
  const head = await git(path, until, "rev-parse", "--verify", "HEAD");
  if (!head.ok) return `its HEAD can't be read: ${head.err}`;
  const top = await git(path, until, "rev-parse", "--show-toplevel");
  if (!top.ok) return `its top folder can't be read: ${top.err}`;
  // The checkout's own fsmonitor and filter drivers would run in git status
  // and ls-files, so each is switched off for these reads. Reading the
  // config runs nothing; no driver is exit 1 with nothing on stderr.
  const drivers = await git(
    path,
    until,
    "config",
    "--name-only",
    "--get-regexp",
    "^filter\\..*\\.(clean|smudge|process|required)$",
  );
  if (!drivers.ok && drivers.err !== "") {
    return `its filter drivers can't be read: ${drivers.err}`;
  }
  const off = ["-c", "core.fsmonitor=false"];
  for (const line of drivers.out.split("\n")) {
    if (line === "") continue;
    // Only a plain name can be given an override that names it: git reads a
    // -c up to its first =, a pattern's line ends at U+2028 or U+2029, and
    // a byte that isn't UTF-8 doesn't decode back. Any other name, or no
    // name, means the check can't be made safely.
    const m = /^filter\.([A-Za-z0-9._+-]+)\.[a-z]+$/.exec(line);
    if (!m) {
      const name = line.slice("filter.".length, line.lastIndexOf("."));
      return `its filter driver ${JSON.stringify(name)} can't be switched off`;
    }
    if (off.includes(`filter.${m[1]}.clean=`)) continue;
    off.push(
      "-c",
      `filter.${m[1]}.clean=`,
      "-c",
      `filter.${m[1]}.process=`,
      "-c",
      `filter.${m[1]}.required=false`,
    );
  }
  const status = await git(
    path,
    until,
    ...off,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored",
    // Whatever .gitmodules or the repo's config says to ignore.
    "--ignore-submodules=none",
  );
  if (!status.ok) return `its git status can't be read: ${status.err}`;
  // Tracked files marked assume-unchanged (a lower-case tag) or skip-worktree
  // (S): status doesn't look at them, so they are printed too. Their modes
  // say which are submodules (160000).
  const flagged = await git(path, until, ...off, "ls-files", "-s", "-v", "-z");
  if (!flagged.ok) return `its index flags can't be read: ${flagged.err}`;
  const entries = status.out.split("\0").filter((l) => l !== "");
  const submodules = new Set<string>();
  const paths: string[] = [];
  for (const line of flagged.out.split("\0")) {
    // "TAG MODE ID STAGE\tPATH"
    const m = /^(\S) (\d+) \S+ \d+\t(.*)$/s.exec(line);
    if (!m) continue;
    if (m[2] === "160000") submodules.add(m[3]);
    if (/^[a-zS]$/.test(m[1])) paths.push(m[3]);
  }
  // Paths from the top; a rename's or copy's entry is followed by its old
  // path. Only an untracked folder (??), such as a nested repository, or a
  // listed submodule is walked file by file; an ignored folder is not.
  const walk = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const p = entries[i].slice(3);
    paths.push(p);
    if (entries[i].startsWith("?? ") || submodules.has(p)) walk.add(p);
    if ("RC".includes(entries[i][0])) paths.push(entries[++i] ?? "");
  }
  return {
    head: head.out.trim(),
    status: entries,
    prints: await prints(top.out.trim(), paths, walk, until),
  };
}

/** What differs between two states of the checkout. */
function compare(
  before: State | string,
  after: State | string,
): SourceCheck {
  const headBefore = typeof before === "string" ? null : before.head;
  const headAfter = typeof after === "string" ? null : after.head;
  if (typeof before === "string" || typeof after === "string") {
    return {
      headBefore,
      headAfter,
      unchanged: null,
      changes: [before, after].filter((s) => typeof s === "string"),
    };
  }
  const changes: string[] = [];
  if (before.head !== after.head) {
    changes.push(`HEAD moved from ${before.head} to ${after.head}`);
  }
  const was = new Set(before.status);
  const is = new Set(after.status);
  for (const l of after.status) if (!was.has(l)) changes.push(`now: ${l}`);
  for (const l of before.status) if (!is.has(l)) changes.push(`gone: ${l}`);
  const [a, b] = [before.prints, after.prints];
  if (typeof a === "string" || typeof b === "string") {
    const why = [a, b].filter((s) => typeof s === "string");
    return {
      headBefore,
      headAfter,
      // A change seen is a change; otherwise it can't be said.
      unchanged: changes.length ? false : null,
      changes: [
        ...changes,
        ...why.map((w) => `the files git status lists weren't compared: ${w}`),
      ],
    };
  }
  for (const [p, print] of a) {
    if (b.has(p) && b.get(p) !== print) changes.push(`changed: ${p}`);
  }
  return { headBefore, headAfter, unchanged: changes.length === 0, changes };
}

/**
 * Writes the commit's files, from the checkout's own folder down, into `to`,
 * stopping at `until`. Its error, or null.
 */
async function exportCommit(
  path: string,
  commit: string,
  to: string,
  until: number,
): Promise<string | null> {
  const found = await git(path, until, "cat-file", "-e", `${commit}^{commit}`);
  if (found.err === LATE) return LATE;
  if (!found.ok) return `the commit ${commit} isn't in ${path}`;
  const where = await git(
    path,
    until,
    "rev-parse",
    "--show-toplevel",
    "--show-prefix",
  );
  if (where.err === LATE) return LATE;
  if (!where.ok) return `${path} is not a git checkout: ${where.err}`;
  const [top, prefix = ""] = where.out.split("\n");
  const tree = prefix ? `${commit}:${prefix}` : commit;
  await Deno.mkdir(to, { recursive: true });
  const left = until - Date.now();
  if (left <= 0) return LATE;
  let tar: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: unpacking the exported commit needs tar; its arguments are fixed (extract stdin into a folder this trial made), an array, never a shell, with a cleared environment
    tar = new Deno.Command("tar", {
      args: ["-x", "-f", "-", "-C", to],
      clearEnv: true,
      env: { PATH: GIT_ENV().PATH, LANG: "C" },
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
      detached: true,
    }).spawn();
  } catch (error) {
    return `tar could not start: ${message(error)}`;
  }
  const tarErr = collect(tar.stderr);
  let archive: Deno.ChildProcess;
  try {
    // From the top: in a subfolder, git archives only what is under it.
    // swamp-quality-ignore deno-command: copying exactly the given commit needs git archive; only the tree varies, a commit checked as a full ID plus the subfolder git reported; arguments are an array, never a shell
    archive = new Deno.Command("git", {
      args: ["archive", "--format=tar", tree],
      cwd: top,
      clearEnv: true,
      env: GIT_ENV(),
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      detached: true,
    }).spawn();
  } catch (error) {
    killGroup(tar.pid);
    tarErr.cancel();
    await tar.stdin.close().catch(() => {});
    await tar.status;
    return `git archive could not start: ${message(error)}`;
  }
  const archiveErr = collect(archive.stderr);
  const piping = new AbortController();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    killGroup(archive.pid);
    killGroup(tar.pid);
    piping.abort();
    archiveErr.cancel();
    tarErr.cancel();
  }, left);
  // Each, once ended, takes what it started with it.
  const ended = (c: Deno.ChildProcess) =>
    c.status.then((s) => {
      killGroup(c.pid);
      return s;
    });
  try {
    const [made, unpacked, why, tarWhy] = await Promise.all([
      ended(archive),
      ended(tar),
      archiveErr.text,
      tarErr.text,
      archive.stdout.pipeTo(tar.stdin, { signal: piping.signal }).catch(
        () => {},
      ),
    ]);
    if (late) return LATE;
    if (!made.success) return `git archive failed: ${why.trim()}`;
    if (!unpacked.success) return `tar failed: ${tarWhy.trim()}`;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The last lines of what a command printed, its errors first. */
export function tail(r: SwampResult): string {
  const all = [r.stderr.trimEnd(), r.stdout.trimEnd()].filter((t) => t)
    .join("\n");
  const lines = all.split("\n").slice(-TAIL_LINES).join("\n");
  return lines.length > TAIL_CHARS
    ? `…${lines.slice(lines.length - TAIL_CHARS + 1)}`
    : lines;
}

/** The names in every `dataArtifacts` list in swamp's answer, in order. */
export function dataNames(stdout: string): string[] {
  const names: string[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object" && value !== null) {
      for (const [k, v] of Object.entries(value)) {
        if (k === "dataArtifacts" && Array.isArray(v)) {
          for (const a of v) {
            const name = (a as { name?: unknown })?.name;
            if (typeof name === "string" && !names.includes(name)) {
              names.push(name);
            }
          }
        } else walk(v);
      }
    }
  };
  objects(stdout).forEach(walk);
  return names;
}

/** The most of the time limit kept for cleaning up. */
const RESERVE_MS = 10_000;
/** How long each clean-up command may take. */
const TIDY_MS = 2_000;

/** The statuses a part of a run, such as a job or step, may have in a pass. */
const PART_PASSED = new Set(["succeeded", "skipped"]);

/**
 * Where swamp puts the data a method wrote. What is under it is the
 * extension's own, such as a request whose status is "agreed", never swamp's
 * account of the run, so no status or error is read from it.
 */
const DATA = "dataArtifacts";

/** Whether an `error` value says nothing: null, false, "", {} or []. */
const blank = (e: unknown) =>
  e === undefined || e === null || e === false || e === "" ||
  (typeof e === "object" && Object.keys(e as object).length === 0);

/**
 * The error an answer names, as text, or null: an `error` in a top-level
 * object it printed, or in any object inside one that itself has a status,
 * such as a job or step, outside {@link DATA}.
 */
export function reportedError(stdout: string): string | null {
  let found: string | null = null;
  const said = (e: unknown) => {
    if (found !== null || blank(e)) return;
    found = typeof e === "string" ? e : JSON.stringify(e);
  };
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (typeof value === "object" && value !== null) {
      if ("status" in value) said((value as { error?: unknown }).error);
      for (const [k, v] of Object.entries(value)) if (k !== DATA) walk(v);
    }
  };
  for (const o of objects(stdout)) {
    said(o.error);
    walk(o);
  }
  return found;
}

/**
 * Why a run that exited 0 failed, or null. It passed only when it names no
 * error (see {@link reportedError}), at least one object it printed has a
 * status, every such status is "succeeded", and every status inside them,
 * such as a job's or a step's, is "succeeded" or "skipped". Nothing under
 * {@link DATA} is read.
 */
export function statusError(stdout: string): string | null {
  const named = reportedError(stdout);
  if (named !== null) {
    return `swamp ended with code 0 but reported an error: ${named}`;
  }
  const top = objects(stdout);
  const said = top.filter((o) => "status" in o).map((o) => o.status);
  if (said.length === 0) {
    return "swamp ended with code 0 but reported no status";
  }
  let bad = said.find((s) => s !== "succeeded");
  const walk = (value: unknown, nested: boolean) => {
    if (Array.isArray(value)) value.forEach((v) => walk(v, true));
    else if (typeof value === "object" && value !== null) {
      for (const [k, v] of Object.entries(value)) {
        if (k === DATA) continue;
        if (
          nested && k === "status" && bad === undefined &&
          !PART_PASSED.has(v as string)
        ) bad = v;
        walk(v, true);
      }
    }
  };
  top.forEach((o) => walk(o, false));
  return bad === undefined
    ? null
    : `swamp ended with code 0 but reported status ${JSON.stringify(bad)}`;
}

/** Tries one extension at a commit. */
export async function trial(
  spec: TrialSpec,
  deps: TrialDeps,
): Promise<Trial> {
  const started = Date.now();
  // One limit for everything; the end of it is kept for cleaning up.
  const limit = spec.limitSeconds * 1000;
  const hard = started + limit;
  const end = hard - Math.min(RESERVE_MS, limit / 4);
  const before = await state(spec.path, end);
  if (spec.commit && typeof before === "string") {
    throw new Error(`${spec.path} can't be tried at a commit: ${before}`);
  }
  const temp = await deps.makeTempDir();
  const repo = `${temp}/repo`;
  const run = new Run(
    { swamp: deps.swamp, makeTempDir: deps.makeTempDir },
    repo,
    spec.limitSeconds,
    end,
  );
  const tidyMs = () => Math.min(TIDY_MS, hard - Date.now());
  const setup: Step<SetupKind>[] = [];
  const records: RunRecord[] = [];
  const problems: string[] = [];
  let forgotten: Promise<string | null> = Promise.resolve(null);
  let extension = "";
  let version = "";
  let folderRemoved = false;
  let source: SourceCheck;
  let failure: unknown = undefined;
  try {
    await Deno.mkdir(repo);
    // Every input file is written now, before any code under test runs, and
    // only as a new file: nothing that code plants, such as a pipe, can be
    // where one goes. JSON is YAML, and each file is taken as it is.
    let file = 0;
    const inputFiles: (string | null)[][] = [];
    for (const r of spec.runs) {
      const files: (string | null)[] = [];
      for (const inputs of r.inputsList.length ? r.inputsList : [r.inputs]) {
        if (Object.keys(inputs).length === 0) {
          files.push(null);
          continue;
        }
        const at = `${temp}/inputs-${++file}.json`;
        await Deno.writeTextFile(at, JSON.stringify(inputs), {
          createNew: true,
        });
        files.push(at);
      }
      inputFiles.push(files);
    }
    const late = await run.init();
    if (late === null) forgotten = run.forget(tidyMs());
    let n = 0;
    /** Exports a checkout at a commit, or uses it as it is, and links it. */
    const add = async (path: string, commit: string) => {
      let from = path;
      if (commit) {
        from = `${temp}/source-${++n}`;
        const step = await run.step({
          kind: "export",
          name: `${path} at ${commit}`,
          work: () => exportCommit(path, commit, from, end),
        });
        setup.push(step);
        if (step.status === "failed") return null;
      }
      let has;
      const since = Date.now();
      try {
        // Only for the time left: a file of it may never finish reading.
        const reading = readContents(from);
        // A read that ends after the limit has nobody waiting for it.
        reading.catch(() => {});
        has = await within(reading, end);
      } catch (error) {
        has = error instanceof Error ? error.message : String(error);
      }
      if (has === OUT_OF_TIME || typeof has === "string") {
        setup.push({
          kind: "link",
          name: path,
          status: "failed",
          seconds: Math.round((Date.now() - since) / 100) / 10,
          error: has === OUT_OF_TIME ? LATE : has,
        });
        return null;
      }
      setup.push(await run.link(from, has.workflows, path));
      return has;
    };
    for (const d of spec.dependencies) {
      if ("path" in d) await add(d.path, d.commit);
      else {
        const ref = d.version ? `${d.extension}@${d.version}` : d.extension;
        setup.push(
          await run.step({
            kind: "pull",
            name: ref,
            work: async () => {
              const r = await run.call(deps.swamp, ["extension", "pull", ref]);
              return r.timedOut
                ? LATE
                : r.code === 0
                ? reportedError(r.stdout)
                : errorOf(r);
            },
          }),
        );
      }
    }
    const has = await add(spec.path, spec.commit);
    extension = has ? extensionName(has.name) : "";
    version = has?.version ?? "";
    const scratch = async (args: string[]) =>
      await run.call(deps.scratch, args);
    if (setup.every((s) => s.status === "passed")) {
      for (const i of spec.instances) {
        setup.push(
          await run.step({
            kind: "create",
            name: `${i.name} (${i.type})`,
            work: async () => {
              const r = await scratch([
                "behavior",
                "create",
                i.type,
                i.name,
                ...Object.entries(i.settings).flatMap(([k, v]) => [
                  "--global-arg",
                  `${k}:json=${JSON.stringify(v)}`,
                ]),
              ]);
              return r.timedOut
                ? LATE
                : r.code === 0
                ? reportedError(r.stdout)
                : errorOf(r);
            },
          }),
        );
      }
    }
    if (setup.every((s) => s.status === "passed")) {
      for (const [ri, r] of spec.runs.entries()) {
        const list = r.inputsList.length ? r.inputsList : [r.inputs];
        for (const i of list.keys()) {
          const input = r.inputsList.length ? i + 1 : null;
          const since = Date.now();
          const args = r.workflow
            ? ["workflow", "run", r.workflow]
            : ["behavior", "run", r.instance, r.method];
          const path = inputFiles[ri][i];
          if (path !== null) {
            args.push("--input-file", path);
            if (!r.workflow) args.push("--literal-inputs");
          }
          const done = await scratch(args);
          records.push({
            kind: r.workflow ? "workflow" : "method",
            name: r.workflow || `${r.method} on ${r.instance}`,
            input,
            exitCode: done.code,
            seconds: Math.round((Date.now() - since) / 100) / 10,
            outputTail: tail(done),
            dataNames: dataNames(done.stdout),
            error: done.timedOut
              ? LATE
              : done.code === 0
              ? statusError(done.stdout)
              : errorOf(done),
          });
        }
      }
    }
  } catch (error) {
    failure = error;
  }
  // Each part of the cleanup is tried, whatever the others did.
  const tidy = async (what: string, work: () => Promise<string | null>) => {
    try {
      const why = await work();
      if (why) problems.push(`${what}: ${why}`);
      return why === null;
    } catch (error) {
      problems.push(`${what}: ${message(error)}`);
      return false;
    }
  };
  const left = "its entry in swamp's workspace list is left";
  // The early removal's own result is not needed: the next one says it all.
  await forgotten.catch(() => null);
  await tidy(left, () => run.forget(tidyMs()));
  folderRemoved = await tidy(
    `the folder ${temp} is left`,
    () => removeTrialFolder(temp),
  );
  try {
    source = compare(before, await state(spec.path, hard));
  } catch (error) {
    source = {
      headBefore: typeof before === "string" ? null : before.head,
      headAfter: null,
      unchanged: null,
      changes: [message(error)],
    };
  }
  if (failure !== undefined) {
    const cleanup = [
      ...(folderRemoved ? [`the folder ${temp} was removed`] : []),
      ...problems,
    ];
    const how = source.unchanged === true
      ? "unchanged"
      : source.unchanged === false
      ? source.changes.join("; ")
      : `could not be checked: ${source.changes.join("; ")}`;
    throw new Error(
      `${message(failure)}. Cleanup: ${cleanup.join("; ")}. Source: ${how}`,
    );
  }
  return {
    extension,
    version,
    path: spec.path,
    commit: spec.commit || null,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    setup,
    runs: records,
    source,
    folderRemoved,
    problems,
  };
}
