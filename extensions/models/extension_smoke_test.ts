/**
 * @puddleworks/extension-smoke-test — Scratch-repo extension smoke and offline tests
 *
 * Pull one swamp extension, or link a local checkout of one, into a throwaway swamp repo, check that it installs, that each of its types can be created and described and that each of its workflows validates, run only the methods listed for it as safe, record each step as passed or failed, and remove the repo.
 *
 * Output: One record per run: the extension and the version tested, or the
 * checkout, and for each step its name, passed or failed, the time taken,
 * and the error when it failed, taken from the method summary for a method.
 * The steps are the pull or link, creating each type, describing each type,
 * validating each workflow, and each listed smoke method. A failed step
 * does not stop the others, unless the pull or link itself failed. The
 * record also says whether the throwaway repo was removed. The answer lists
 * the steps and their errors, and says "No smoke methods are listed for
 * this extension." when there are none. An extension that is not in the
 * registry is answered "No such extension in the registry."; a missing
 * version of one that is there is a failed pull.
 *
 * `trial` tries an extension at an exact commit: the commit's files exported
 * to a temporary folder, its dependency extensions added as sources, named
 * instances made, and only the listed methods and workflows run with their
 * inputs, each run recorded with its exit code, duration, output tail and
 * data names. The folder and its workspace entry are removed even after a
 * failure, and the source checkout's HEAD and git status are checked
 * unchanged. See docs/adr/0001 to 0003.
 *
 * Out of scope:
 * - Running with the network blocked, clearing caches and scanning source for network calls (a later revision)
 * - Running workflows that are not listed for a trial
 * - Publishing, or changing the source checkout
 * - Installing into any of my real repos
 * - Rehearsing typeVersion upgrades (@puddleworks/extension-upgrade-rehearsal)
 *
 * `run` takes any extension. `runFromPhrase`, which the recipe calls, tests
 * only @puddleworks and @swamp extensions, because testing an extension loads
 * its code on this computer as the person running it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { answerText, refusalText, trialText } from "./_lib/answer.ts";
import { makeRealSwamp, type Swamp } from "./_lib/command.ts";
import {
  extensionName,
  extensionVersion,
  parseSmokeMethods,
} from "./_lib/extension.ts";
import { type Deps, smoke } from "./_lib/smoke.ts";
import { looksSecret, redact, redactAll, secretValues } from "./_lib/redact.ts";
import { TYPE } from "./_lib/source.ts";
import {
  COMMIT,
  runPassed,
  scratchEnv,
  type Trial,
  trial,
  type TrialDeps,
  type TrialSpec,
  which,
} from "./_lib/trial.ts";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({
  smokeMethods: z.string().min(1).describe(
    'The methods safe to run, as a JSON list of {extension, type, method, inputs}, such as [{"extension":"@puddleworks/harvester","type":"@puddleworks/harvester","method":"report","inputs":{}}]. Default [], which runs no method.',
  ),
});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  extension: z.string().default("").describe(
    "The extension to pull from the registry, as owner/name with or without the @, such as puddleworks/harvester. Leave empty when path is given.",
  ),
  version: z.string().default("").describe(
    "The version to pull. Empty means the latest. Not used with path.",
  ),
  path: z.string().default("").describe(
    "A local checkout of an extension to test instead of pulling one. The checkout is only read. Not reachable from the recipe.",
  ),
  limitSeconds: z.number().int().min(1).max(1500).default(8).describe(
    "How long the whole run may take. Steps not finished by then are recorded as failed and the repo is still removed. The default fits the recipe's 10 seconds; give more for a large extension.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** One step of a run. */
export const StepSchema = z.object({
  kind: z.enum(["pull", "link", "create", "describe", "validate", "run"]),
  name: z.string().describe(
    "What the step was done to: the extension, a type, a workflow, or METHOD on TYPE",
  ),
  status: z.enum(["passed", "failed"]),
  seconds: z.number(),
  error: z.string().nullable().describe(
    "Why it failed, in full; for a method, the error in its method summary",
  ),
});

/** The answer to one run, and the record it is made from. */
export const ItemSchema = z.object({
  text: z.string().describe("The whole answer, with its line breaks"),
  outcome: z.enum(["passed", "failed", "refused"]).describe(
    "refused: the phrase was asked for an extension it doesn't test, and nothing was run",
  ),
  extension: z.string(),
  version: z.string().describe(
    "The version tested, or the one asked for when it could not be pulled",
  ),
  path: z.string().nullable().describe("The checkout, when one was tested"),
  seconds: z.number().describe("How long the whole run took"),
  steps: z.array(StepSchema),
  notChecked: z.array(z.string()).describe(
    "What the extension has that no step checks",
  ),
  smokeMethodsListed: z.number().int(),
  repoRemoved: z.boolean().describe("Whether the throwaway repo is gone"),
  problems: z.array(z.string()).describe("What could not be cleaned up"),
});
/** The answer to one run. */
export type Item = z.infer<typeof ItemSchema>;

/**
 * One run's result: one item with the answer and every step, or none when the
 * extension is not in the registry, so the recipe gives its empty answer.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(ItemSchema).describe(
    "The answer as one item, because the recipe engine shows 20 items at most",
  ),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** The real swamp, and a folder under the system's temp directory. */
export const REAL_DEPS: Deps = {
  swamp: makeRealSwamp(),
  makeTempDir: async () =>
    await Deno.realPath(
      await Deno.makeTempDir({ prefix: "extension-smoke-test-" }),
    ),
};

/** Tests one extension or checkout with the given swamp. */
export async function runWith(
  args: RunArgs,
  settings: GlobalArgs,
  deps: Deps,
): Promise<Item[]> {
  const path = args.path.trim();
  if ((args.extension.trim() === "") === (path === "")) {
    throw new Error("give an extension or path, one of them and not both");
  }
  if (path && !path.startsWith("/")) {
    throw new Error(`path must be a full path, starting with /: "${path}"`);
  }
  const target = path ? { path: await Deno.realPath(path) } : {
    extension: extensionName(args.extension),
    version: extensionVersion(args.version),
  };
  const methods = parseSmokeMethods(settings.smokeMethods);
  const found = await smoke(target, methods, args.limitSeconds, deps);
  if (found === null) return [];
  return [{
    text: answerText(found),
    outcome: found.steps.every((s) => s.status === "passed")
      ? "passed"
      : "failed",
    ...found,
  }];
}

/** The collectives the phrase tests. */
const PHRASE_COLLECTIVES = ["@puddleworks", "@swamp"];

/** What the phrase asks for. */
export const PhraseArgsSchema = z.object({
  extension: z.string().min(1).describe(
    "The extension to pull from the registry, as owner/name. Only @puddleworks and @swamp extensions are tested.",
  ),
});
/** The input of one run from the phrase. */
export type PhraseArgs = z.infer<typeof PhraseArgsSchema>;

/** {@link runWith} for the phrase: other collectives get a refusal. */
export async function runFromPhraseWith(
  args: PhraseArgs,
  settings: GlobalArgs,
  deps: Deps,
): Promise<Item[]> {
  const extension = extensionName(args.extension);
  if (!PHRASE_COLLECTIVES.includes(extension.split("/")[0])) {
    return [{
      text: refusalText(extension),
      outcome: "refused",
      extension,
      version: "",
      path: null,
      seconds: 0,
      steps: [],
      notChecked: [],
      smokeMethodsListed: 0,
      repoRemoved: true,
      problems: [],
    }];
  }
  return await runWith(RunArgsSchema.parse({ extension }), settings, deps);
}

/**
 * Pulls one swamp extension, or links a local checkout of one, into a
 * throwaway swamp repo, tries each step and removes the repo.
 */
export function run(args: RunArgs, settings: GlobalArgs): Promise<Item[]> {
  return runWith(args, settings, REAL_DEPS);
}

/** {@link run} for the phrase: only @puddleworks and @swamp extensions. */
export function runFromPhrase(
  args: PhraseArgs,
  settings: GlobalArgs,
): Promise<Item[]> {
  return runFromPhraseWith(args, settings, REAL_DEPS);
}

/** Inputs as a mapping of names to values. */
const Inputs = z.record(z.string(), z.unknown());

/** Arguments for `trial`. */
export const TrialArgsSchema = z.object({
  path: z.string().min(1).describe(
    "The extension's checkout, as a full path. It is only read.",
  ),
  commit: z.string().default("").describe(
    "The full commit ID to try. Its files are exported, so uncommitted edits play no part. Empty tries the folder as it is.",
  ),
  dependencies: z.array(z.object({
    path: z.string().default(""),
    commit: z.string().default(""),
    extension: z.string().default(""),
    version: z.string().default(""),
  })).default([]).describe(
    "Extensions the one tried needs, each a checkout path with a full commit ID, or a published extension with its version (empty for the latest).",
  ),
  instances: z.array(z.object({
    name: z.string(),
    type: z.string(),
    settings: Inputs.default({}),
  })).default([]).describe(
    "Instances to make before the runs: a name, a type and its settings.",
  ),
  runs: z.array(z.object({
    method: z.string().default(""),
    workflow: z.string().default(""),
    instance: z.string().default(""),
    inputs: Inputs.default({}),
    inputsList: z.array(Inputs).default([]),
  })).default([]).describe(
    "What to run, in order: a method of one of the instances, or a workflow, with its inputs, or one run for each of inputsList. Nothing else is run. Inputs are stored with the run, so never put a secret in them.",
  ),
  binDir: z.string().default("").describe(
    "A folder of stand-in programs, as a full path, put first on the PATH of the runs only.",
  ),
  limitSeconds: z.number().int().min(1).max(3600).default(600).describe(
    "How long the whole trial may take. The folder is removed even when the time runs out.",
  ),
});
/** The inputs of one trial. */
export type TrialArgs = z.infer<typeof TrialArgsSchema>;
/** The inputs of one trial as they may be given, before defaults. */
export type TrialInput = z.input<typeof TrialArgsSchema>;

/** A name of an instance or method: it can't be read as an option. */
const NAME = /^[A-Za-z0-9][\w-]*$/;
/** A workflow name: an extension's, such as @owner/name-weekly, or a plain one. */
const WORKFLOW = /^@?[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/;

async function fullPath(what: string, text: string): Promise<string> {
  const path = text.trim();
  if (!path.startsWith("/")) {
    throw new Error(`${what} must be a full path, starting with /: "${path}"`);
  }
  return await Deno.realPath(path);
}

function commitOf(what: string, text: string): string {
  const commit = text.trim();
  if (!COMMIT.test(commit)) {
    throw new Error(`${what} is not a full commit ID: "${text}"`);
  }
  return commit;
}

/** The trial asked for, refused when anything in it is wrong. */
export async function trialSpec(args: TrialArgs): Promise<TrialSpec> {
  const dependencies = await Promise.all(
    args.dependencies.map(async (d, i) => {
      const what = `dependency ${i + 1}`;
      if ((d.path.trim() === "") === (d.extension.trim() === "")) {
        throw new Error(`${what}: give a path or an extension, not both`);
      }
      return d.path.trim()
        ? {
          path: await fullPath(what, d.path),
          commit: commitOf(`${what}'s commit`, d.commit),
        }
        : {
          extension: extensionName(d.extension),
          version: extensionVersion(d.version),
        };
    }),
  );
  const names = new Set<string>();
  for (const i of args.instances) {
    if (!NAME.test(i.name)) {
      throw new Error(`"${i.name}" is not an instance name`);
    }
    if (names.has(i.name)) throw new Error(`two instances are named ${i.name}`);
    if (!TYPE.test(i.type)) throw new Error(`"${i.type}" is not a type`);
    for (const k of Object.keys(i.settings)) {
      if (!/^[A-Za-z_]\w*$/.test(k)) {
        throw new Error(`${i.name}: "${k}" is not a setting name`);
      }
    }
    names.add(i.name);
  }
  for (const [n, r] of args.runs.entries()) {
    const what = `run ${n + 1}`;
    if ((r.method === "") === (r.workflow === "")) {
      throw new Error(`${what}: give a method or a workflow, not both`);
    }
    if (Object.keys(r.inputs).length && r.inputsList.length) {
      throw new Error(`${what}: give inputs or inputsList, not both`);
    }
    if (r.workflow) {
      if (!WORKFLOW.test(r.workflow)) {
        throw new Error(`${what}: "${r.workflow}" is not a workflow name`);
      }
      if (r.instance) throw new Error(`${what}: a workflow takes no instance`);
    } else {
      if (!NAME.test(r.method)) {
        throw new Error(`${what}: "${r.method}" is not a method name`);
      }
      if (!names.has(r.instance)) {
        throw new Error(`${what}: "${r.instance}" is not one of the instances`);
      }
    }
  }
  return {
    path: await fullPath("path", args.path),
    commit: args.commit.trim() ? commitOf("commit", args.commit) : "",
    dependencies,
    instances: args.instances,
    runs: args.runs,
    limitSeconds: args.limitSeconds,
  };
}

/** The real swamp twice: as `run` uses it, and for the runs of a trial. */
export async function realTrialDeps(binDir: string): Promise<TrialDeps> {
  const env = Deno.env.toObject();
  const program = await which("swamp", env.PATH ?? "");
  if (program === null) throw new Error("swamp was not found on the PATH");
  return {
    swamp: makeRealSwamp(),
    scratch: makeRealSwamp(() => scratchEnv(env, binDir), Deno.kill, program),
    makeTempDir: REAL_DEPS.makeTempDir,
  };
}

/** One trial's answer, and the record it is made from. */
export const TrialItemSchema = z.object({
  text: z.string().describe("The whole answer, with its line breaks"),
  outcome: z.enum(["passed", "failed"]).describe(
    "passed: every setup step and run passed and the source is unchanged",
  ),
  extension: z.string(),
  version: z.string(),
  path: z.string(),
  commit: z.string().nullable(),
  seconds: z.number(),
  setup: z.array(StepSchema.extend({
    kind: z.enum(["export", "pull", "link", "create"]),
  })),
  runs: z.array(z.object({
    kind: z.enum(["method", "workflow"]),
    name: z.string(),
    input: z.number().int().nullable(),
    exitCode: z.number().int().nullable(),
    seconds: z.number(),
    outputTail: z.string(),
    dataNames: z.array(z.string()),
    error: z.string().nullable(),
  })),
  source: z.object({
    headBefore: z.string().nullable(),
    headAfter: z.string().nullable(),
    unchanged: z.boolean().nullable(),
    changes: z.array(z.string()),
  }),
  folderRemoved: z.boolean(),
  problems: z.array(z.string()),
});
/** One trial's answer. */
export type TrialItem = z.infer<typeof TrialItemSchema>;

/** One trial's result. */
export const TrialResultSchema = z.object({
  args: TrialArgsSchema,
  item: TrialItemSchema,
  ranAt: z.iso.datetime(),
});
/** One trial's result, as written to the trial resource. */
export type TrialResult = z.infer<typeof TrialResultSchema>;

/** Tries one extension with these dependencies on swamp. */
export async function trialWith(
  args: TrialArgs,
  makeDeps: (binDir: string) => Promise<TrialDeps>,
): Promise<TrialItem> {
  // What the code under test printed, and what the caller gave, may hold a
  // key: none is kept or shown, in the record or in an error.
  const secrets = secretValues(Deno.env.toObject());
  let found: Trial;
  try {
    const spec = await trialSpec(args);
    const binDir = args.binDir.trim()
      ? await fullPath("binDir", args.binDir)
      : "";
    if (binDir && looksSecret(binDir, secrets)) {
      throw new Error("binDir looks like it holds a key; use another folder");
    }
    if (binDir && !(await Deno.stat(binDir)).isDirectory) {
      throw new Error(`binDir is not a folder: ${binDir}`);
    }
    const deps = await makeDeps(binDir);
    // Whole, before any of it is cut to a tail or read: a cut can't leave
    // part of a key behind.
    const clean = (swamp: Swamp): Swamp => async (a, o) => {
      const r = await swamp(a, o);
      return {
        ...r,
        stdout: redact(r.stdout, secrets),
        stderr: redact(r.stderr, secrets),
      };
    };
    found = redactAll(
      await trial(spec, {
        ...deps,
        swamp: clean(deps.swamp),
        scratch: clean(deps.scratch),
      }),
      secrets,
    );
  } catch (error) {
    throw new Error(
      redact(error instanceof Error ? error.message : String(error), secrets),
    );
  }
  const passed = found.setup.every((s) => s.status === "passed") &&
    found.runs.every(runPassed) &&
    found.source.unchanged === true && found.problems.length === 0;
  return {
    text: trialText(found),
    outcome: passed ? "passed" : "failed",
    ...found,
  };
}

/**
 * Tries an extension at an exact commit, with its dependency extensions, in a
 * throwaway swamp repo, and removes it.
 */
export function runTrial(args: TrialArgs): Promise<TrialItem> {
  return trialWith(args, realTrialDeps);
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run, runFromPhrase, runTrial };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** The `@puddleworks/extension-smoke-test` model: one `run` method that writes one result. */
export const model = {
  type: "@puddleworks/extension-smoke-test",
  version: "2026.12.28.2",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.28.1",
      description:
        "Add the trial method. The run method, its settings and its stored results are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.28.2",
      description:
        "Remove the temporary folder even when a run left a folder without write permission, and stop or report what a run started that outlives it. Settings and stored results are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    result: {
      description:
        "One record per run: the extension and the version tested, or " +
        "the checkout, and for each step its name, passed or failed, " +
        "the time taken, and the error when it failed, taken from the " +
        "method summary for a method. The steps are the pull or link, " +
        "creating each type, describing each type, validating each " +
        "workflow, and each listed smoke method. A failed step does not" +
        " stop the others, unless the pull or link itself failed. The " +
        "record also says whether the throwaway repo was removed. The " +
        'answer lists the steps and their errors, and says "No smoke ' +
        'methods are listed for this extension." when there are none. ' +
        'An extension that is not in the registry is answered "No such ' +
        'extension in the registry."; a missing version of one that is ' +
        "there is a failed pull.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    trial: {
      description:
        "One record per trial: the extension, its version and the commit " +
        "tried; each setup step (export, link, pull, instance created) " +
        "with passed or failed; each run with its exit code, duration, " +
        "the last lines of its output and the names of the data it wrote; " +
        "whether the source checkout's HEAD, git status and listed files " +
        "are unchanged; " +
        "and whether the temporary folder and its workspace entry were " +
        "removed, naming any folder left behind.",
      schema: TrialResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "Pull one swamp extension, or link a local checkout of one, into a throwaway swamp repo, check that it installs, that each of its types can be created and described and that each of its workflows validates, run only the methods listed for it as safe, record each step as passed or failed, and remove the repo.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const items = await behaviour.run(args, context.globalArgs);
        const result: Result = { args, items, ranAt: new Date().toISOString() };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
    trial: {
      description:
        "Try an extension at an exact commit: export the commit to a temporary folder, make a throwaway swamp repo with it and its dependency extensions as sources, create the named instances, run only the listed methods and workflows with their inputs, record each run's exit code, duration, output tail and data names, then remove the folder and its workspace entry and check the source checkout is unchanged. The runs get no keys or tokens, and the caller's stand-in programs first on their PATH.",
      arguments: TrialArgsSchema,
      execute: async (args: TrialArgs, context: MethodContext) => {
        const item = await behaviour.runTrial(args);
        const result: TrialResult = {
          // The inputs and settings, their names included, are kept redacted.
          args: redactAll(args, secretValues(Deno.env.toObject())),
          item,
          ranAt: new Date().toISOString(),
        };
        const handle = await context.writeResource("trial", "trial", result);
        return { dataHandles: [handle] };
      },
    },
    runFromPhrase: {
      description:
        "What the recipe calls: run with the usual limits, for @puddleworks and @swamp extensions only. Testing an extension loads its code on this computer as you, so any other is refused in a sentence and nothing is run.",
      arguments: PhraseArgsSchema,
      execute: async (args: PhraseArgs, context: MethodContext) => {
        const items = await behaviour.runFromPhrase(args, context.globalArgs);
        const result: Result = {
          args: RunArgsSchema.parse(args),
          items,
          ranAt: new Date().toISOString(),
        };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
  },
};
