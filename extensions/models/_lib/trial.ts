/**
 * One trial: an extension at an exact commit, with its dependency extensions,
 * in a throwaway swamp repo; named instances made, the listed methods and
 * workflows run with their inputs, each run recorded; then the folder and its
 * workspace entry removed and the source checkout checked unchanged.
 *
 * @module
 */
import type { Swamp, SwampResult } from "./command.ts";
import { extensionName, readContents } from "./extension.ts";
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

/**
 * The variables the listed runs keep: where things are, and the language.
 * No key, token or password: swamp passes its account check on the saved
 * login in its config folder.
 */
const SCRATCH_KEPT = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TZ",
  "TMPDIR",
  "NO_COLOR",
  "SWAMP_HOME",
  "SWAMP_CONFIG_DIR",
  "SWAMP_CLUB_URL",
  "SWAMP_CA_CERT",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "DENO_DIR",
]);

/**
 * The environment of the listed runs: only {@link SCRATCH_KEPT} and `LC_`
 * variables, and the PATH with the caller's stand-in folder first.
 */
export function scratchEnv(
  env: Record<string, string>,
  binDir: string,
): Record<string, string> {
  const kept = Object.fromEntries(
    Object.entries(env).filter(([k]) =>
      SCRATCH_KEPT.has(k) || k.startsWith("LC_")
    ),
  );
  const path = env.PATH ?? "";
  return {
    ...kept,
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

async function git(
  cwd: string,
  ...args: string[]
): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    const r = await new Deno.Command("git", {
      args,
      cwd,
      clearEnv: true,
      env: GIT_ENV(),
      stdin: "null",
    }).output();
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    return { ok: r.success, out: text(r.stdout), err: text(r.stderr).trim() };
  } catch (error) {
    return {
      ok: false,
      out: "",
      err: error instanceof Error ? error.message : String(error),
    };
  }
}

/** HEAD and the whole status of a checkout, ignored files included. */
async function state(
  path: string,
): Promise<{ head: string; status: string[] } | string> {
  const head = await git(path, "rev-parse", "--verify", "HEAD");
  if (!head.ok) return `its HEAD can't be read: ${head.err}`;
  const status = await git(
    path,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored",
  );
  if (!status.ok) return `its git status can't be read: ${status.err}`;
  return {
    head: head.out.trim(),
    status: status.out.split("\0").filter((l) => l !== ""),
  };
}

/** What differs between two states of the checkout. */
function compare(
  before: Awaited<ReturnType<typeof state>>,
  after: Awaited<ReturnType<typeof state>>,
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
  return { headBefore, headAfter, unchanged: changes.length === 0, changes };
}

/**
 * Writes the commit's files, from the checkout's own folder down, into `to`.
 * Its error, or null.
 */
async function exportCommit(
  path: string,
  commit: string,
  to: string,
): Promise<string | null> {
  const found = await git(path, "cat-file", "-e", `${commit}^{commit}`);
  if (!found.ok) return `the commit ${commit} isn't in ${path}`;
  const where = await git(
    path,
    "rev-parse",
    "--show-toplevel",
    "--show-prefix",
  );
  if (!where.ok) return `${path} is not a git checkout: ${where.err}`;
  const [top, prefix = ""] = where.out.split("\n");
  const tree = prefix ? `${commit}:${prefix}` : commit;
  await Deno.mkdir(to, { recursive: true });
  try {
    // From the top: in a subfolder, git archives only what is under it.
    const archive = new Deno.Command("git", {
      args: ["archive", "--format=tar", tree],
      cwd: top,
      clearEnv: true,
      env: GIT_ENV(),
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const tar = new Deno.Command("tar", {
      args: ["-x", "-f", "-", "-C", to],
      clearEnv: true,
      env: { PATH: GIT_ENV().PATH, LANG: "C" },
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    const [made, unpacked, why] = await Promise.all([
      archive.status,
      tar.output(),
      new Response(archive.stderr).text(),
      archive.stdout.pipeTo(tar.stdin).catch(() => {}),
    ]);
    if (!made.success) return `git archive failed: ${why.trim()}`;
    if (!unpacked.success) {
      return `tar failed: ${new TextDecoder().decode(unpacked.stderr).trim()}`;
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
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

/** Tries one extension at a commit. */
export async function trial(
  spec: TrialSpec,
  deps: TrialDeps,
): Promise<Trial> {
  const started = Date.now();
  const before = await state(spec.path);
  if (spec.commit && typeof before === "string") {
    throw new Error(`${spec.path} can't be tried at a commit: ${before}`);
  }
  const temp = await deps.makeTempDir();
  const repo = `${temp}/repo`;
  const run = new Run(
    { swamp: deps.swamp, makeTempDir: deps.makeTempDir },
    repo,
    spec.limitSeconds,
  );
  const setup: Step<SetupKind>[] = [];
  const records: RunRecord[] = [];
  const problems: string[] = [];
  let forgotten: Promise<string | null> = Promise.resolve(null);
  let extension = "";
  let version = "";
  let folderRemoved = false;
  let source: SourceCheck;
  try {
    await Deno.mkdir(repo);
    const late = await run.init();
    if (late === null) forgotten = run.forget();
    let n = 0;
    /** Exports a checkout at a commit, or uses it as it is, and links it. */
    const add = async (path: string, commit: string) => {
      let from = path;
      if (commit) {
        from = `${temp}/source-${++n}`;
        const step = await run.step({
          kind: "export",
          name: `${path} at ${commit}`,
          work: () => exportCommit(path, commit, from),
        });
        setup.push(step);
        if (step.status === "failed") return null;
      }
      let has;
      try {
        has = await readContents(from);
      } catch (error) {
        setup.push({
          kind: "link",
          name: path,
          status: "failed",
          seconds: 0,
          error: error instanceof Error ? error.message : String(error),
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
              return r.timedOut ? LATE : r.code === 0 ? null : errorOf(r);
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
              return r.timedOut ? LATE : r.code === 0 ? null : errorOf(r);
            },
          }),
        );
      }
    }
    if (setup.every((s) => s.status === "passed")) {
      let file = 0;
      for (const r of spec.runs) {
        const list = r.inputsList.length ? r.inputsList : [r.inputs];
        for (const [i, inputs] of list.entries()) {
          const input = r.inputsList.length ? i + 1 : null;
          const since = Date.now();
          const args = r.workflow
            ? ["workflow", "run", r.workflow]
            : ["behavior", "run", r.instance, r.method];
          if (Object.keys(inputs).length > 0) {
            // JSON is YAML, and the file is taken as it is.
            const path = `${temp}/inputs-${++file}.json`;
            await Deno.writeTextFile(path, JSON.stringify(inputs));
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
              ? null
              : errorOf(done),
          });
        }
      }
    }
  } finally {
    await forgotten;
    const entry = await run.forget();
    if (entry) {
      problems.push(`its entry in swamp's workspace list is left: ${entry}`);
    }
    const folder = await removeFolder(temp);
    if (folder) problems.push(`the folder ${temp} is left: ${folder}`);
    folderRemoved = folder === null;
    source = compare(before, await state(spec.path));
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
