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
 * Out of scope:
 * - Running with the network blocked, clearing caches and scanning source for network calls (a later revision)
 * - Running workflows end to end
 * - Publishing, or changing the source checkout
 * - Installing into any of my real repos
 *
 * `run` takes any extension. `runFromPhrase`, which the recipe calls, tests
 * only @puddleworks and @swamp extensions, because testing an extension loads
 * its code on this computer as the person running it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { answerText, refusalText } from "./_lib/answer.ts";
import { makeRealSwamp } from "./_lib/command.ts";
import {
  extensionName,
  extensionVersion,
  parseSmokeMethods,
} from "./_lib/extension.ts";
import { type Deps, smoke } from "./_lib/smoke.ts";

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

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run, runFromPhrase };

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
  version: "2026.12.22.1",
  globalArguments: GlobalArgsSchema,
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
