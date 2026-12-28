/**
 * One smoke run: a throwaway swamp repo, the extension pulled or linked into
 * it, each step tried, and the repo removed.
 *
 * @module
 */
import type { Swamp, SwampResult } from "./command.ts";
import {
  type Contents,
  extensionName,
  readContents,
  type SmokeMethod,
  type WorkflowFile,
} from "./extension.ts";

/** What a step does. */
export type StepKind =
  | "pull"
  | "link"
  | "create"
  | "describe"
  | "validate"
  | "run";

/** One step and how it went. */
export interface Step<K extends string = StepKind> {
  /** What it does. */
  kind: K;
  /** What it does it to: a type, a workflow, or `METHOD on TYPE`. */
  name: string;
  /** How it went. */
  status: "passed" | "failed";
  /** How long it took. */
  seconds: number;
  /** Why it failed; null when it passed. */
  error: string | null;
}

/** One smoke run. */
export interface Smoke {
  /** The extension tested, as `@owner/name`. */
  extension: string;
  /** The version tested; what was asked for when nothing was pulled. */
  version: string;
  /** The checkout, or null when it was pulled. */
  path: string | null;
  /** How long the whole run took. */
  seconds: number;
  /** Every step, in the order they are shown. */
  steps: Step[];
  /** What the extension has that no step checks. */
  notChecked: string[];
  /** How many methods the list has for this extension. */
  smokeMethodsListed: number;
  /** Whether the throwaway repo is gone. */
  repoRemoved: boolean;
  /** What could not be cleaned up. */
  problems: string[];
}

/** What to test. */
export type Target =
  | { extension: string; version: string }
  | { path: string };

/** What a run reaches the outside world through. */
export interface Deps {
  /** Runs swamp. */
  swamp: Swamp;
  /** Makes an empty folder and returns its real path. */
  makeTempDir: () => Promise<string>;
}

/** How many swamp commands run at once. */
export const AT_ONCE = 8;
/** The end of the time limit that is kept for deleting the repo. */
export const CLEANUP_MS = 300;
/** What an unfinished step says. */
export const LATE = "not finished in time";

/** How long each clean-up command may take. */
const TIDY_MS = 2_000;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Every JSON object swamp printed; some commands print several. */
export function objects(text: string): Json[] {
  const found: Json[] = [];
  for (const [part] of text.matchAll(/^\{(?:.*\}$|[^]*?^\})/gm)) {
    try {
      const value: unknown = JSON.parse(part);
      if (isObject(value)) found.push(value);
    } catch {
      // Not JSON after all.
    }
  }
  return found;
}

/** Why a command failed, in swamp's own words. */
export function errorOf(r: SwampResult): string {
  for (const o of [...objects(r.stderr), ...objects(r.stdout)]) {
    if (typeof o.error === "string" && o.error) return o.error;
  }
  return (r.stderr || r.stdout).trim() || `swamp ended with code ${r.code}`;
}

const notFound = (ref: string) => `Extension ${ref} not found in the registry.`;

/** One thing to do: gives its error, or null when it passed. */
export interface Task<K extends string = StepKind> {
  kind: K;
  name: string;
  work: () => Promise<string | null>;
}

const failed = (kind: StepKind, file: string, error: string): Task => ({
  kind,
  name: file,
  work: () => Promise.resolve(error),
});
const missing = (kind: StepKind, file: string) =>
  failed(kind, file, "the manifest lists this file, but it isn't there");

/** The order the steps are shown in. */
const ORDER: StepKind[] = [
  "pull",
  "link",
  "create",
  "describe",
  "validate",
  "run",
];

/** One run in its throwaway repo. */
export class Run {
  readonly #deps: Deps;
  readonly #started = Date.now();
  readonly #end: number;
  readonly #repo: string;
  /** The repo's entry in swamp's workspace list: its name, or how it stands. */
  #entry: { name: string } | "unknown" | "none" = "unknown";

  /** `end`, when given, is when the work stops in place of the usual one. */
  constructor(deps: Deps, repo: string, limitSeconds: number, end?: number) {
    this.#deps = deps;
    this.#repo = repo;
    this.#end = end ?? this.#started + limitSeconds * 1000 - CLEANUP_MS;
  }

  seconds(since = this.#started): number {
    return Math.round((Date.now() - since) / 100) / 10;
  }

  /** Runs swamp in the throwaway repo for as long as the time limit allows. */
  async #swamp(...args: string[]): Promise<SwampResult> {
    return await this.call(this.#deps.swamp, args);
  }

  /** Runs this swamp in the throwaway repo for as long as the time limit allows. */
  async call(swamp: Swamp, args: string[]): Promise<SwampResult> {
    const timeoutMs = this.#end - Date.now();
    return timeoutMs <= 0
      ? { code: null, stdout: "", stderr: "", timedOut: true }
      : await swamp(args, { cwd: this.#repo, timeoutMs });
  }

  /** The error of a command that only has to succeed. */
  async #check(...args: string[]): Promise<string | null> {
    const r = await this.#swamp(...args);
    return r.timedOut ? LATE : r.code === 0 ? null : errorOf(r);
  }

  /** Does one task, unless the time is up, and records how it went. */
  async step<K extends string>(
    { kind, name, work }: Task<K>,
  ): Promise<Step<K>> {
    const since = Date.now();
    const error = since < this.#end ? await work() : LATE;
    return {
      kind,
      name,
      status: error === null ? "passed" : "failed",
      seconds: this.seconds(since),
      error,
    };
  }

  /** Does the tasks in order, {@link AT_ONCE} at a time, and waits for all. */
  async #all(tasks: Task[]): Promise<Step[]> {
    const steps: Step[] = new Array(tasks.length);
    let next = 0;
    const worker = async () => {
      while (next < tasks.length) {
        const i = next++;
        steps[i] = await this.step(tasks[i]);
      }
    };
    const ended = await Promise.allSettled(
      Array.from({ length: AT_ONCE }, worker),
    );
    for (const e of ended) if (e.status === "rejected") throw e.reason;
    return steps;
  }

  /** Makes the repo. Its error, or null. */
  async init(): Promise<string | null> {
    const r = await this.#swamp(
      "repo",
      "init",
      this.#repo,
      "--tool",
      "none",
      "--no-vault",
    );
    if (r.timedOut) return LATE;
    if (r.code !== 0) {
      throw new Error(`could not make the throwaway repo: ${errorOf(r)}`);
    }
    const entry = objects(r.stdout)[0]?.workspace;
    if (isObject(entry)) {
      this.#entry = entry.registered === true && typeof entry.name === "string"
        ? { name: entry.name }
        : "none";
    }
    return null;
  }

  /**
   * Takes the repo out of swamp's workspace list, where `repo init` put it.
   * What went wrong, or null.
   */
  async forget(timeoutMs = TIDY_MS): Promise<string | null> {
    if (this.#entry === "none") return null;
    // Listing and removing share the one budget.
    const end = Date.now() + timeoutMs;
    // From the folder above: the repo itself may be half made.
    const cwd = this.#repo.slice(0, this.#repo.lastIndexOf("/")) || "/";
    const options = () => ({ cwd, timeoutMs: end - Date.now() });
    if (options().timeoutMs <= 0) return LATE;
    try {
      if (this.#entry === "unknown") {
        const list = await this.#deps.swamp(["workspace", "list"], options());
        if (list.code !== 0) return list.timedOut ? LATE : errorOf(list);
        const all = objects(list.stdout)[0]?.workspaces;
        // Unknown is not empty: it may still hold the entry.
        if (!Array.isArray(all)) {
          return "swamp's workspace list could not be read";
        }
        const mine = all.filter((w) => isObject(w) && w.path === this.#repo);
        if (mine.length === 0) {
          this.#entry = "none";
          return null;
        }
        // An entry for the repo that has no name can't be removed.
        if (mine.some((w) => typeof w.name !== "string")) {
          return "swamp's workspace list could not be read";
        }
        this.#entry = { name: mine[0].name as string };
      }
      const { name } = this.#entry;
      if (options().timeoutMs <= 0) return `${name}: ${LATE}`;
      const r = await this.#deps.swamp(
        ["workspace", "remove", name],
        options(),
      );
      if (r.code !== 0) {
        return `${name}: ${r.timedOut ? LATE : errorOf(r)}`;
      }
      this.#entry = "none";
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** Pulls the extension. Null when it is not in the registry. */
  async pull(name: string, version: string): Promise<Step | null> {
    const ref = version ? `${name}@${version}` : name;
    let known = true;
    const step = await this.step({
      kind: "pull",
      name: ref,
      work: async () => {
        const error = await this.#check("extension", "pull", ref);
        if (error === notFound(ref)) {
          known = version !== "" &&
            await this.#check("extension", "info", name) !== notFound(name);
        }
        return error;
      },
    });
    return known ? step : null;
  }

  /** Links a checkout, and copies the workflows swamp doesn't load from it. */
  async link(
    path: string,
    workflows: WorkflowFile[],
    name = path,
  ): Promise<Step<"link">> {
    return await this.step({
      kind: "link",
      name,
      work: async () => {
        for (const { file, source, atRoot } of workflows) {
          if (source === null || !atRoot) continue;
          const to = `${this.#repo}/workflows/${file}`;
          await Deno.mkdir(to.slice(0, to.lastIndexOf("/")), {
            recursive: true,
          });
          await Deno.writeTextFile(to, source);
        }
        return await this.#check("extension", "source", "add", path);
      },
    });
  }

  /** Tries everything the extension has, and its listed methods. */
  async checks(has: Contents, methods: SmokeMethod[]): Promise<Step[]> {
    const types: string[] = [];
    const creates: Task[] = [];
    for (const { file, source } of has.models) {
      if (source?.exports === "extension") continue; // see notChecked
      if (source === null) {
        creates.push(missing("create", file));
        continue;
      }
      const { type } = source;
      // Never skipped: a type left out would look like one that passed.
      if (type === null) {
        creates.push(failed(
          "create",
          file,
          "its type could not be read: this tool needs it as text in the file, or as a constant there",
        ));
        continue;
      }
      if (types.includes(type)) {
        creates.push(
          failed("create", file, `another file has the same type, ${type}`),
        );
        continue;
      }
      types.push(type);
      const name = `smoke-${types.length}`;
      creates.push({
        kind: "create",
        name: type,
        work: () => this.#check("behavior", "create", type, name),
      });
    }
    // Once first: swamp doesn't know a type written as a constant until a
    // command has loaded every type.
    if (has.models.some((m) => m.source?.constant)) {
      await this.#swamp("behavior", "type", "search");
    }
    const tasks: Task[] = [
      // First, because they take the longest.
      ...methods.map((m, i) => this.#method(m, i, has.name, types)),
      ...creates,
      ...types.map((t): Task => ({
        kind: "describe",
        name: t,
        work: () => this.#check("behavior", "type", "describe", t),
      })),
      ...has.workflows.map(({ file, source, name }): Task =>
        source === null ? missing("validate", file) : {
          kind: "validate",
          name: name ?? file,
          work: () =>
            name === null
              ? Promise.resolve("the file has no workflow name")
              : this.#validate(name),
        }
      ),
    ];
    const steps = await this.#all(tasks);
    return ORDER.flatMap((kind) => steps.filter((s) => s.kind === kind));
  }

  async #validate(name: string): Promise<string | null> {
    const r = await this.#swamp("workflow", "validate", name);
    if (r.timedOut) return LATE;
    const answer = [...objects(r.stdout), ...objects(r.stderr)]
      .find((o) => typeof o.passed === "boolean");
    if (r.code === 0 && answer?.passed === true) return null;
    const failed =
      (Array.isArray(answer?.validations)
        ? answer.validations.filter(isObject)
        : []).filter((v) => v.passed === false);
    return failed.length
      ? failed.map((v) => `${v.name}: ${v.error ?? "failed"}`).join("; ")
      : errorOf(r);
  }

  #method(m: SmokeMethod, i: number, of: string, types: string[]): Task {
    return {
      kind: "run",
      name: `${m.method} on ${m.type}`,
      work: async () => {
        if (!types.includes(m.type)) return `${of} has no type ${m.type}`;
        const name = `run-${i + 1}`;
        const args = ["behavior", "run", m.type, m.method, name];
        if (Object.keys(m.inputs).length > 0) {
          // A file, and taken as it is: no value is evaluated or read as a path.
          const file = `${this.#repo}/${name}-inputs.json`;
          await Deno.writeTextFile(file, JSON.stringify(m.inputs));
          args.push("--input-file", file, "--literal-inputs");
        }
        const r = await this.#swamp(...args);
        if (r.timedOut) return LATE;
        if (r.code === 0) return null;
        const report = await this.#swamp(
          "report",
          "get",
          "@swamp/method-summary",
          "--model",
          name,
        );
        const summary = objects(report.stdout)[0]?.json;
        return isObject(summary) && typeof summary.error === "string" &&
            summary.error
          ? summary.error
          : errorOf(r);
      },
    };
  }
}

/** What the manifest has, or lacks, that gets no step. */
function notChecked(has: Contents): string[] {
  if (has.models.length + has.workflows.length === 0) {
    return ["any type or workflow, as the manifest lists none"];
  }
  return has.models.filter((m) => m.source?.exports === "extension")
    .map((m) => `${m.file}, which only adds to another type`);
}

/**
 * Gives the owner full rights on `dir` and every folder in it, so what they
 * hold can be deleted. Only folders are changed, each checked with lstat
 * first, so a link is never followed out of `dir`.
 */
async function makeWritable(dir: string): Promise<void> {
  const info = await Deno.lstat(dir).catch(() => null);
  if (!info?.isDirectory) return;
  await Deno.chmod(dir, 0o700).catch(() => {});
  const inside: string[] = [];
  try {
    for await (const e of Deno.readDir(dir)) {
      if (e.isDirectory && !e.isSymlink) inside.push(`${dir}/${e.name}`);
    }
  } catch {
    return;
  }
  for (const d of inside) await makeWritable(d);
}

/** Deletes the folder. What went wrong, or null. */
export async function removeFolder(path: string): Promise<string | null> {
  for (let tries = 1;; tries++) {
    try {
      await Deno.remove(path, { recursive: true });
      return null;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return null;
      // A process that was just killed may still have been writing.
      if (tries === 3) {
        return error instanceof Error ? error.message : String(error);
      }
      // A run may have left a folder it can't be emptied from.
      if (error instanceof Deno.errors.PermissionDenied) {
        await makeWritable(path);
      }
      await new Promise((go) => setTimeout(go, 50));
    }
  }
}

/** Tests one extension. Null when it is not in the registry. */
export async function smoke(
  target: Target,
  methods: SmokeMethod[],
  limitSeconds: number,
  deps: Deps,
): Promise<Smoke | null> {
  // Before anything is made: a path that holds no extension is a mistake.
  const checkout = "path" in target ? await readContents(target.path) : null;
  const repo = await deps.makeTempDir();
  const run = new Run(deps, repo, limitSeconds);
  let found: Omit<Smoke, "seconds" | "repoRemoved" | "problems"> | null = null;
  let forgotten: Promise<string | null> = Promise.resolve(null);
  const problems: string[] = [];
  let repoRemoved = false;
  try {
    const late = await run.init();
    // While the pull runs, so it costs no time.
    if (late === null) forgotten = run.forget();
    const path = "path" in target ? target.path : null;
    const first = "path" in target
      ? await run.link(target.path, checkout?.workflows ?? [])
      : await run.pull(target.extension, target.version);
    if (first !== null) {
      let has = checkout;
      if (first.status === "passed" && "extension" in target) {
        try {
          has = await readContents(
            `${repo}/.swamp/pulled-extensions/${target.extension}`,
          );
        } catch (error) {
          first.status = "failed";
          first.error = `it was pulled, but its manifest can't be read: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      }
      const extension = "extension" in target
        ? target.extension
        : extensionName(checkout?.name ?? "");
      const listed = methods.filter((m) => m.extension === extension);
      found = {
        extension,
        version: has?.version ?? ("version" in target ? target.version : ""),
        path,
        steps: [
          first,
          ...(has && first.status === "passed"
            ? await run.checks(has, listed)
            : []),
        ],
        notChecked: has && first.status === "passed" ? notChecked(has) : [],
        smokeMethodsListed: listed.length,
      };
    }
  } finally {
    await forgotten;
    // Again only if it isn't out yet, such as after an init that failed.
    const entry = await run.forget();
    if (entry) {
      problems.push(`its entry in swamp's workspace list is left: ${entry}`);
    }
    const folder = await removeFolder(repo);
    if (folder) problems.push(`the folder ${repo} is left: ${folder}`);
    repoRemoved = folder === null;
  }
  return found && { ...found, seconds: run.seconds(), repoRemoved, problems };
}
