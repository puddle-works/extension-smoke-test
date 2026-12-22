/**
 * Tests of the behaviour: what a smoke run does, records and cleans up, with a
 * fake swamp and real temp folders. The last few use a stand-in `swamp` script.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { MAX_ERROR, oneLine } from "./_lib/answer.ts";
import {
  makeRealSwamp,
  type Swamp,
  swampEnv,
  type SwampResult,
} from "./_lib/command.ts";
import {
  extensionName,
  extensionVersion,
  parseSmokeMethods,
  readContents,
} from "./_lib/extension.ts";
import { AT_ONCE } from "./_lib/smoke.ts";
import {
  type Item,
  model,
  type Result,
  ResultSchema,
  RunArgsSchema,
  runFromPhraseWith,
  runWith,
} from "./extension_smoke_test.ts";

// ---- A fake swamp -----------------------------------------------------------

const H = "@puddleworks/harvester";
const REPORT = JSON.stringify([{ extension: H, type: H, method: "report" }]);

const json = (code: number, body: unknown): SwampResult => ({
  code,
  stdout: code === 0 ? JSON.stringify(body, null, 2) : "",
  stderr: code === 0 ? "" : JSON.stringify(body, null, 2),
  timedOut: false,
});

interface Ext {
  types?: string[];
  workflows?: string[];
  version?: string;
  /** Source of a model file, in place of the usual one. */
  sources?: Record<string, string>;
}

const slug = (s: string) => s.replace(/[^a-z0-9]+/g, "_").replace(/^_/, "");

/** Writes an extension the way swamp unpacks a pulled one, or as a checkout. */
async function writeExtension(
  root: string,
  name: string,
  ext: Ext,
  checkout = false,
) {
  const models = `${root}/${checkout ? "extensions/" : ""}models`;
  await Deno.mkdir(models, { recursive: true });
  await Deno.mkdir(`${root}/workflows`, { recursive: true });
  const files: string[] = [];
  for (const t of ext.types ?? []) {
    files.push(`${slug(t)}.ts`);
    await Deno.writeTextFile(
      `${models}/${slug(t)}.ts`,
      `const x = { type: "text" };\nexport const model = {\n  type: "${t}",\n};\n`,
    );
  }
  for (const [file, source] of Object.entries(ext.sources ?? {})) {
    files.push(file);
    await Deno.writeTextFile(`${models}/${file}`, source);
  }
  const flows: string[] = [];
  for (const w of ext.workflows ?? []) {
    flows.push(`workflow-${slug(w)}.yaml`);
    await Deno.writeTextFile(
      `${root}/workflows/workflow-${slug(w)}.yaml`,
      `id: 1\nname: "${w}"\n`,
    );
  }
  await Deno.writeTextFile(
    `${root}/manifest.yaml`,
    [
      `name: "${name}"`,
      `version: "${ext.version ?? "2026.12.18.5"}"`,
      `models: ${JSON.stringify(files)}`,
      `workflows: ${JSON.stringify(flows)}`,
    ].join("\n"),
  );
}

interface World {
  /** What the registry holds. */
  registry?: Record<string, Ext>;
  /** Gives another answer to a command, by its words. */
  on?: (
    args: string[],
    cwd: string,
  ) => SwampResult | Promise<SwampResult | undefined> | undefined;
  /** How long each command takes. */
  delayMs?: number;
}

/** A fake swamp that keeps count of what it was asked. */
function fake(world: World = {}) {
  const registry = world.registry ?? {
    [H]: { types: [H], workflows: [`${H}-weekly`] },
  };
  const calls: string[][] = [];
  const dirs: string[] = [];
  const workspaces = new Map<string, string>();
  let running = 0;
  let most = 0;
  const swamp: Swamp = async (args, { cwd, timeoutMs }) => {
    calls.push(args);
    running++;
    most = Math.max(most, running);
    try {
      const wait = world.delayMs ?? 0;
      if (wait) {
        await new Promise((r) => setTimeout(r, Math.min(wait, timeoutMs)));
        if (wait > timeoutMs) {
          return { code: null, stdout: "", stderr: "", timedOut: true };
        }
      }
      const given = await world.on?.(args, cwd);
      if (given) return given;
      const two = args.slice(0, 2).join(" ");
      if (two === "repo init") {
        workspaces.set("throwaway", args[2]);
        return json(0, { workspace: { registered: true, name: "throwaway" } });
      }
      if (two === "workspace remove") {
        workspaces.delete(args[2]);
        return json(0, { name: args[2] });
      }
      if (two === "workspace list") {
        return json(0, {
          workspaces: [...workspaces].map(([name, path]) => ({ name, path })),
        });
      }
      if (two === "extension pull") {
        const [name, version] = splitRef(args[2]);
        const ext = registry[name];
        if (!ext || (version && version !== ext.version)) {
          return json(1, {
            error: `Extension ${args[2]} not found in the registry.`,
          });
        }
        await writeExtension(
          `${cwd}/.swamp/pulled-extensions/${name}`,
          name,
          ext,
        );
        return json(0, { name });
      }
      if (two === "extension info") {
        return registry[args[2]] ? json(0, { name: args[2] }) : json(1, {
          error: `Extension ${args[2]} not found in the registry.`,
        });
      }
      if (two === "workflow validate") return json(0, { passed: true });
      if (args.slice(0, 3).join(" ") === "behavior type search") {
        return json(0, {
          results: Object.values(registry).flatMap((e) => e.types ?? [])
            .map((raw) => ({ raw })),
        });
      }
      return json(0, { status: "succeeded" });
    } finally {
      running--;
    }
  };
  return {
    calls,
    dirs,
    workspaces,
    most: () => most,
    /** The commands that start with these words. */
    asked: (words: string) =>
      calls.filter((c) => `${c.join(" ")} `.startsWith(`${words} `)),
    deps: {
      swamp,
      makeTempDir: async () => {
        const dir = await Deno.realPath(
          await Deno.makeTempDir({ prefix: "smoke-test-unit-" }),
        );
        dirs.push(dir);
        return dir;
      },
    },
  };
}

function splitRef(ref: string): [string, string] {
  const at = ref.lastIndexOf("@");
  return at > 0 ? [ref.slice(0, at), ref.slice(at + 1)] : [ref, ""];
}

type Fake = ReturnType<typeof fake>;

const args = (a: Record<string, unknown>) => RunArgsSchema.parse(a);
const go = async (
  f: Fake,
  a: Record<string, unknown>,
  smokeMethods = REPORT,
): Promise<Item[]> => await runWith(args(a), { smokeMethods }, f.deps);

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Nothing of the run is left: no folder, and no entry in swamp's list. */
async function assertClean(f: Fake) {
  assertEquals(f.dirs.length, 1);
  assertEquals(await exists(f.dirs[0]), false, "the folder is still there");
  assertEquals([...f.workspaces], [], "the workspace entry is still there");
}

const shown = (item: Item) =>
  item.steps.map((s) => `${s.status} ${s.kind} ${s.name}`);

// ---- AC1: each step of a passing run ----------------------------------------

Deno.test("AC1: harvester is pulled, created, described, validated and its method run", async () => {
  const f = fake();
  const [item, ...more] = await go(f, { extension: "puddleworks/harvester" });
  assertEquals(more, []);
  assertEquals(shown(item), [
    `passed pull ${H}`,
    `passed create ${H}`,
    `passed describe ${H}`,
    `passed validate ${H}-weekly`,
    `passed run report on ${H}`,
  ]);
  assertEquals(item.outcome, "passed");
  assertEquals(item.version, "2026.12.18.5");
  assertEquals(item.repoRemoved, true);
  assertEquals(f.asked("extension pull"), [["extension", "pull", H]]);
  assertEquals(f.asked(`behavior create ${H}`).length, 1);
  assertEquals(f.asked(`behavior type describe ${H}`).length, 1);
  assertEquals(f.asked(`workflow validate ${H}-weekly`).length, 1);
  assertEquals(f.asked(`behavior run ${H} report`).length, 1);
  assertStringIncludes(
    item.text,
    `${H} 2026.12.18.5: all 5 steps passed in `,
  );
  assertMatch(item.text, /^passed {2}pull {2}\d+\.\d s$/m);
  assertStringIncludes(item.text, "The throwaway repo was removed.");
  await assertClean(f);
});

Deno.test("AC1: a given version is the one pulled", async () => {
  const f = fake();
  await go(f, { extension: H, version: "2026.12.18.5" });
  assertEquals(f.asked("extension pull"), [[
    "extension",
    "pull",
    `${H}@2026.12.18.5`,
  ]]);
});

Deno.test("AC1: every type and workflow has its step, and at most 8 run at once", async () => {
  const types = Array.from({ length: 9 }, (_, i) => `@puddleworks/big/t${i}`);
  const workflows = Array.from({ length: 9 }, (_, i) => `@puddleworks/w${i}`);
  const f = fake({
    registry: { "@puddleworks/big": { types, workflows } },
    delayMs: 5,
  });
  const [item] = await go(f, { extension: "puddleworks/big" });
  assertEquals(item.steps.length, 1 + 9 + 9 + 9);
  assertEquals(item.outcome, "passed");
  assertEquals(f.most(), AT_ONCE);
  const names = f.asked("behavior create").map((c) => c[3]);
  assertEquals(new Set(names).size, 9, "two behaviors share a name");
});

Deno.test("AC1: a name of more than two parts is taken by run", async () => {
  const f = fake({
    registry: { "@swamp/aws/ec2": { types: ["@swamp/aws/ec2/vpc"] } },
  });
  const [item] = await go(f, { extension: "swamp/aws/ec2" });
  assertEquals(item.outcome, "passed");
});

// ---- AC2: a failed step -----------------------------------------------------

Deno.test("AC2: one failed step names its error and the others still run", async () => {
  for (
    const [words, name] of [
      ["behavior create", `create ${H}`],
      ["behavior type describe", `describe ${H}`],
      ["workflow validate", `validate ${H}-weekly`],
    ]
  ) {
    const f = fake({
      on: (a) =>
        a.join(" ").startsWith(words)
          ? json(1, { error: "it broke" })
          : undefined,
    });
    const [item] = await go(f, { extension: H });
    const failed = item.steps.filter((s) => s.status === "failed");
    assertEquals(failed.map((s) => `${s.kind} ${s.name}`), [name]);
    assertEquals(failed[0].error, "it broke");
    assertEquals(item.steps.length, 5);
    assertEquals(item.outcome, "failed");
    assertStringIncludes(item.text, "1 of 5 steps failed");
    assertMatch(item.text, /^FAILED {2}.*: it broke$/m);
    await assertClean(f);
  }
});

Deno.test("AC2: a workflow that validates with failures is failed, with which", async () => {
  const f = fake({
    on: (a) =>
      a[0] === "workflow"
        ? json(0, {
          passed: false,
          validations: [
            { name: "Schema validation", passed: true },
            { name: "Unique job names", passed: false, error: "main twice" },
          ],
        })
        : undefined,
  });
  const [item] = await go(f, { extension: H });
  assertEquals(
    item.steps.find((s) => s.kind === "validate")?.error,
    "Unique job names: main twice",
  );
});

Deno.test("AC2: a failed method's error is the one in its method summary", async () => {
  const f = fake({
    on: (a) => {
      if (a[1] === "run") return json(1, { error: "short", code: "x" });
      if (a[0] === "report") {
        return json(0, { json: { error: "the whole reason" } });
      }
    },
  });
  const [item] = await go(f, { extension: H });
  assertEquals(item.steps.at(-1)?.error, "the whole reason");
  const run = f.asked("behavior run")[0];
  assertEquals(f.asked("report get"), [[
    "report",
    "get",
    "@swamp/method-summary",
    "--model",
    run[4],
  ]]);
});

Deno.test("AC2: with no method summary, the error is swamp's own", async () => {
  const f = fake({
    on: (a) => {
      if (a[1] === "run") return json(1, { error: "Unknown method" });
      if (a[0] === "report") return json(1, { error: "Report not found" });
    },
  });
  const [item] = await go(f, { extension: H });
  assertEquals(item.steps.at(-1)?.error, "Unknown method");
});

Deno.test("AC2: after a failed pull nothing else runs", async () => {
  const f = fake({
    on: (a) =>
      a[1] === "pull" ? json(1, { error: "registry is down" }) : undefined,
  });
  const [item] = await go(f, { extension: H });
  assertEquals(shown(item), [`failed pull ${H}`]);
  assertEquals(item.steps[0].error, "registry is down");
  assertEquals(f.asked("behavior"), []);
  await assertClean(f);
});

// ---- AC3: only listed methods -----------------------------------------------

Deno.test("AC3: with none listed it says so and runs no method", async () => {
  const other = JSON.stringify([
    {
      extension: "@puddleworks/other",
      type: "@puddleworks/other",
      method: "x",
    },
  ]);
  for (const list of ["[]", other]) {
    const f = fake();
    const [item] = await go(f, { extension: H }, list);
    assertEquals(f.asked("behavior run"), []);
    assertEquals(item.smokeMethodsListed, 0);
    assertEquals(item.outcome, "passed");
    assertStringIncludes(
      item.text,
      "No smoke methods are listed for this extension.",
    );
  }
});

Deno.test("AC3: a listed method on a type the extension doesn't have is failed, not run", async () => {
  const f = fake();
  const [item] = await go(
    f,
    { extension: H },
    JSON.stringify([{ extension: H, type: "@else/where", method: "wipe" }]),
  );
  assertEquals(f.asked("behavior run"), []);
  assertEquals(item.steps.at(-1)?.status, "failed");
  assertEquals(item.steps.at(-1)?.error, `${H} has no type @else/where`);
});

Deno.test("AC3: a method's inputs go through a file, never evaluated", async () => {
  let seen: unknown;
  const f = fake({
    on: async (a) => {
      if (a[1] === "run") {
        assert(a.includes("--literal-inputs"));
        const file = a[a.indexOf("--input-file") + 1];
        seen = JSON.parse(await Deno.readTextFile(file));
      }
      return undefined;
    },
  });
  const inputs = { a: "@/etc/hosts", b: "${{ vault.get(x, y) }}", n: 2 };
  await go(
    f,
    { extension: H },
    JSON.stringify([{ extension: H, type: H, method: "report", inputs }]),
  );
  assertEquals(seen, inputs);
});

Deno.test("AC3: two methods of one type each get a behavior of their own", async () => {
  const f = fake();
  const two = ["report", "refresh"].map((method) => ({
    extension: "puddleworks/Harvester",
    type: H,
    method,
  }));
  const [item] = await go(f, { extension: H }, JSON.stringify(two));
  assertEquals(shown(item).slice(-2), [
    `passed run report on ${H}`,
    `passed run refresh on ${H}`,
  ]);
  const names = f.asked("behavior run").map((c) => c[4]);
  assertEquals(new Set(names).size, 2);
});

// ---- AC4: nothing left behind -----------------------------------------------

Deno.test("AC4: the repo is gone when swamp can't start or a step throws", async () => {
  for (const words of ["repo init", "extension pull", "behavior create"]) {
    const f = fake({
      on: (a) => {
        if (a.join(" ").startsWith(words)) throw new Error("boom");
        return undefined;
      },
    });
    await assertRejects(() => go(f, { extension: H }), Error, "boom");
    await assertClean(f);
  }
});

Deno.test("AC4: a repo init that fails is an error, and its entry is looked up and removed", async () => {
  const f = fake({
    on: (a) => {
      if (a[0] !== "repo") return undefined;
      f.workspaces.set("half", a[2]);
      f.workspaces.set("mine", "/some/real/repo");
      return json(1, { error: "disk full" });
    },
  });
  await assertRejects(() => go(f, { extension: H }), Error, "disk full");
  assertEquals([...f.workspaces.keys()], ["mine"]);
  assertEquals(await exists(f.dirs[0]), false);
});

Deno.test("AC4: at the time limit unfinished steps are failed and the repo is gone", async () => {
  const f = fake({
    on: (a) =>
      a[1] === "run"
        ? new Promise((r) =>
          setTimeout(
            () => r({ code: null, stdout: "", stderr: "", timedOut: true }),
            700,
          )
        )
        : undefined,
  });
  const started = Date.now();
  const [item] = await go(f, { extension: H, limitSeconds: 1 });
  assert(Date.now() - started < 1100);
  assertEquals(shown(item).filter((s) => s.startsWith("failed")), [
    `failed run report on ${H}`,
  ]);
  assertEquals(item.steps.at(-1)?.error, "not finished in time");
  assertEquals(f.asked("report get"), [], "no time left to ask for a summary");
  await assertClean(f);
});

Deno.test("AC4: steps that could not start before the limit are failed too", async () => {
  const types = Array.from({ length: 20 }, (_, i) => `@puddleworks/big/t${i}`);
  const f = fake({
    registry: { "@puddleworks/big": { types } },
    delayMs: 150,
  });
  const [item] = await go(f, { extension: "puddleworks/big", limitSeconds: 1 });
  assertEquals(item.steps.length, 41);
  const late = item.steps.filter((s) => s.error === "not finished in time");
  assert(late.length > 0 && late.length < 41, `${late.length} late`);
  assert(f.calls.length < 41, "steps were started after the limit");
  await assertClean(f);
});

Deno.test("AC4: what can't be cleaned up is reported", async () => {
  const f = fake({
    on: (a) =>
      a[0] === "workspace" && a[1] === "remove"
        ? json(1, { error: "locked" })
        : undefined,
  });
  const [item] = await go(f, { extension: H });
  assertEquals(item.repoRemoved, true);
  assertEquals(item.problems.length, 1);
  assertStringIncludes(item.problems[0], "locked");
  assertStringIncludes(item.text, "throwaway");
  assertStringIncludes(item.text, "locked");
});

// ---- AC5: not in the registry -----------------------------------------------

Deno.test("AC5: an unknown extension gives no item, so the recipe's empty answer", async () => {
  for (const version of ["", "2020.01.01.1"]) {
    const f = fake();
    assertEquals(await go(f, { extension: "puddleworks/nope", version }), []);
    await assertClean(f);
  }
});

Deno.test("AC5: an unknown version of a known extension is a failed pull", async () => {
  const f = fake();
  const [item] = await go(f, { extension: H, version: "2020.01.01.1" });
  assertEquals(shown(item), [`failed pull ${H}@2020.01.01.1`]);
  assertStringIncludes(item.steps[0].error ?? "", "not found in the registry");
  await assertClean(f);
});

Deno.test("AC5: a missing dependency is not taken for a missing extension", async () => {
  const f = fake({
    on: (a) =>
      a[1] === "pull"
        ? json(1, { error: "Extension @a/dep not found in the registry." })
        : undefined,
  });
  const [item] = await go(f, { extension: H });
  assertEquals(item.outcome, "failed");
  assertStringIncludes(item.steps[0].error ?? "", "@a/dep");
});

// ---- A checkout -------------------------------------------------------------

async function checkout(ext: Ext): Promise<string> {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "smoke-test-unit-checkout-" }),
  );
  await writeExtension(dir, H, ext, true);
  return dir;
}

async function listing(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const e of Deno.readDir(dir)) {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory) out.push(...await listing(path));
    else out.push(`${path} ${(await Deno.stat(path)).mtime?.getTime()}`);
  }
  return out.sort();
}

Deno.test("a checkout is linked, not pulled, and left as it was", async () => {
  const dir = await checkout({ types: [H], workflows: [`${H}-weekly`] });
  try {
    const before = await listing(dir);
    let copied = "";
    const f = fake({
      on: async (a, cwd) => {
        if (a[0] === "workflow") {
          for await (const e of Deno.readDir(`${cwd}/workflows`)) {
            copied += e.name;
          }
        }
        return undefined;
      },
    });
    const [item] = await go(f, { path: dir });
    assertEquals(shown(item), [
      `passed link ${dir}`,
      `passed create ${H}`,
      `passed describe ${H}`,
      `passed validate ${H}-weekly`,
      `passed run report on ${H}`,
    ]);
    assertEquals(item.path, dir);
    assertEquals(f.asked("extension pull"), []);
    assertEquals(f.asked("extension source add"), [[
      "extension",
      "source",
      "add",
      dir,
    ]]);
    assertEquals(copied, "workflow-puddleworks_harvester_weekly.yaml");
    assertEquals(await listing(dir), before);
    await assertClean(f);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a path that isn't an extension's checkout is refused before a repo is made", async () => {
  const dir = await Deno.makeTempDir({ prefix: "smoke-test-unit-checkout-" });
  try {
    for (const path of [dir, `${dir}/nope`, "relative/path"]) {
      const f = fake();
      await assertRejects(() => go(f, { path }), Error);
      assertEquals(f.calls, []);
      assertEquals(f.dirs, []);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---- What is read from the extension ----------------------------------------

Deno.test("a type is read from the model, as text or as a constant of its file", async () => {
  const f = fake({
    registry: {
      "@a/b": {
        types: ["@a/b/plain"],
        sources: {
          "constant.ts":
            '// const TYPE = "@a/b/old";\nexport const TYPE: string = "@a/b/constant";\nexport const model = {\n  // type: "command/shell",\n  type: TYPE,\n  x: { type: "text" } };',
          "short.ts":
            'const type = "@a/b/short";\nexport const model = { type, version: "1" };',
          "adds.ts":
            'export const extension = { type: "@swamp/git", methods: [] };',
        },
      },
    },
  });
  const [item] = await go(f, { extension: "a/b" }, "[]");
  assertEquals(shown(item), [
    "passed pull @a/b",
    "passed create @a/b/plain",
    "passed create @a/b/constant",
    "passed create @a/b/short",
    "passed describe @a/b/plain",
    "passed describe @a/b/constant",
    "passed describe @a/b/short",
  ]);
});

Deno.test("a model exported as behavior is read like one exported as model", async () => {
  const f = fake({
    registry: {
      "@a/b": {
        sources: {
          "b.ts": 'export const behavior = { type: "@a/b/new" };',
        },
      },
    },
  });
  const [item] = await go(f, { extension: "a/b" }, "[]");
  assertEquals(shown(item).slice(1), [
    "passed create @a/b/new",
    "passed describe @a/b/new",
  ]);
});

Deno.test("C2: swamp lists the types once before a constant type is created", async () => {
  // As the real swamp: a constant type is unknown until something loads it.
  let loaded = false;
  const f = fake({
    registry: {
      "@a/b": {
        sources: {
          "c.ts":
            'const TYPE = "@a/b/c";\nexport const model = { type: TYPE };',
        },
      },
    },
    on: (a) => {
      if (a[2] === "search") loaded = true;
      return a[1] === "create" && !loaded
        ? json(1, { error: `Unknown behavior type: ${a[2]}` })
        : undefined;
    },
  });
  const [item] = await go(f, { extension: "a/b" }, "[]");
  assertEquals(item.outcome, "passed");
  assertEquals(f.asked("behavior type search").length, 1);
  const plain = fake();
  await go(plain, { extension: H });
  assertEquals(plain.asked("behavior type search"), [], "it costs time");
});

Deno.test("C1: a type that can't be read is a failed step, whatever else its file quotes", async () => {
  const f = fake({
    registry: {
      "@a/b": {
        types: ["@a/b/plain"],
        sources: {
          "imported.ts":
            'import { TYPE } from "./x.ts";\n// like "@a/b/plain" and "command/shell"\nexport const model = { type: TYPE };',
          "option.ts": 'export const model = { type: "--repo-dir=/tmp/x" };',
          "built.ts": "export const model = { type: `${NS}/built` };",
        },
      },
    },
  });
  const [item] = await go(f, { extension: "a/b" }, "[]");
  assertEquals(shown(item), [
    "passed pull @a/b",
    "passed create @a/b/plain",
    "failed create imported.ts",
    "failed create option.ts",
    "failed create built.ts",
    "passed describe @a/b/plain",
  ]);
  assertStringIncludes(item.steps[2].error ?? "", "type could not be read");
  assertEquals(f.asked("behavior create").length, 1);
});

Deno.test("C1: a constant type that swamp can't load is failed with swamp's error", async () => {
  const f = fake({
    registry: {
      "@a/b": {
        types: ["@a/b/plain"],
        sources: {
          "broken.ts":
            '// see "@a/b/plain"\nconst T = "@a/b/broken";\nexport const model = { type: T };\nthrow new Error("x");',
        },
      },
    },
    on: (a) =>
      a.includes("@a/b/broken")
        ? json(1, { error: "Unknown type @a/b/broken" })
        : undefined,
  });
  const [item] = await go(f, { extension: "a/b" }, "[]");
  assertEquals(shown(item).filter((s) => s.startsWith("failed")), [
    "failed create @a/b/broken",
    "failed describe @a/b/broken",
  ]);
  assertEquals(item.steps[2].error, "Unknown type @a/b/broken");
});

Deno.test("C1: a second file with the same type is a failed step, not left out", async () => {
  const f = fake({
    registry: {
      "@a/b": {
        types: ["@a/b/plain"],
        sources: {
          "again.ts": 'export const model = { type: "@a/b/plain" };',
        },
      },
    },
  });
  const [item] = await go(f, { extension: "a/b" }, "[]");
  assertEquals(shown(item).slice(1, 3), [
    "passed create @a/b/plain",
    "failed create again.ts",
  ]);
  assertStringIncludes(item.steps[2].error ?? "", "@a/b/plain");
});

Deno.test("C6: a pulled copy whose manifest can't be read is a failed pull", async () => {
  const f = fake({
    on: (a) => a[1] === "pull" ? json(0, { name: H }) : undefined,
  });
  const [item] = await go(f, { extension: H });
  assertEquals(shown(item), [`failed pull ${H}`]);
  assertStringIncludes(item.steps[0].error ?? "", "manifest");
  assertEquals(item.outcome, "failed");
  await assertClean(f);
});

Deno.test("a file the manifest lists and the extension lacks is a failed step", async () => {
  const dir = await checkout({ types: [H] });
  try {
    await Deno.writeTextFile(
      `${dir}/manifest.yaml`,
      `name: "${H}"\nversion: "1"\nmodels: [gone.ts]\nworkflows: [../up.yaml, gone.yaml]\n`,
    );
    const f = fake();
    const [item] = await go(f, { path: dir }, "[]");
    assertEquals(shown(item).slice(1), [
      "failed create gone.ts",
      "failed validate ../up.yaml",
      "failed validate gone.yaml",
    ]);
    const read = await readContents(dir);
    assertEquals(read.workflows.map((w) => w.source), [null, null]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("D1: types under behaviors: are tested like those under models:", async () => {
  const dir = await checkout({ types: [H] });
  try {
    await Deno.mkdir(`${dir}/extensions/behaviors/sub`, { recursive: true });
    for (const [file, type] of [["one.ts", "one"], ["sub/two.ts", "two"]]) {
      await Deno.writeTextFile(
        `${dir}/extensions/behaviors/${file}`,
        `export const behavior = { type: "${H}/${type}" };`,
      );
    }
    const head = `name: "${H}"\nversion: "1"\n`;
    const behaviors = "behaviors: [one.ts, sub/two.ts, gone.ts]\n";
    for (const models of ["", "models: [puddleworks_harvester.ts]\n"]) {
      await Deno.writeTextFile(
        `${dir}/manifest.yaml`,
        head + models + behaviors,
      );
      const f = fake({
        on: (a) =>
          a.join(" ").startsWith(`behavior create ${H}/two`)
            ? json(1, { error: "boom" })
            : undefined,
      });
      const [item] = await go(f, { path: dir }, "[]");
      assertEquals(shown(item).filter((s) => s.includes(" create ")), [
        ...(models ? [`passed create ${H}`] : []),
        `passed create ${H}/one`,
        `failed create ${H}/two`,
        "failed create gone.ts",
      ]);
      assertEquals(item.outcome, "failed");
      assertEquals(item.notChecked, []);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("what is not checked is said, not left out", async () => {
  const f = fake({
    registry: {
      "@a/b": {
        sources: { "adds.ts": 'export const extension = { type: "@a/c" };' },
      },
    },
  });
  const [item] = await go(f, { extension: "a/b" }, "[]");
  assertEquals(item.notChecked, [
    "adds.ts, which only adds to another type",
  ]);
  assertStringIncludes(
    item.text,
    "Not checked: adds.ts, which only adds to another type.",
  );
  const none = fake({ registry: { "@a/b": {} } });
  const [empty] = await go(none, { extension: "a/b" }, "[]");
  assertStringIncludes(
    empty.text,
    "Not checked: any type or workflow, as the manifest lists none.",
  );
  const [usual] = await go(fake(), { extension: H });
  assertEquals(usual.notChecked, []);
});

// ---- 102-5: the phrase tests only @puddleworks and @swamp -------------------

Deno.test("102-5: the phrase refuses other collectives and starts nothing", async () => {
  for (
    const extension of [
      "webframp/github",
      "@webframp/github",
      "swamp-club/x",
      "puddleworks2/y",
      "nobody/nope",
    ]
  ) {
    const f = fake();
    const [item] = await runFromPhraseWith(
      { extension },
      { smokeMethods: REPORT },
      f.deps,
    );
    assertEquals(item.outcome, "refused");
    assertStringIncludes(
      item.text,
      "The phrase tests only @puddleworks and @swamp extensions, because testing one loads its code on this computer as you.",
    );
    assertStringIncludes(item.text, `@${extension.replace(/^@/, "")}`);
    assertEquals(f.calls, []);
    assertEquals(f.dirs, []);
  }
});

Deno.test("102-5: the phrase tests @puddleworks and @swamp, in any letter case", async () => {
  for (const extension of ["Puddleworks/Harvester", "swamp/git"]) {
    const f = fake({
      registry: {
        [H]: { types: [H] },
        "@swamp/git": { types: ["@swamp/git"] },
      },
    });
    const [item] = await runFromPhraseWith(
      { extension },
      { smokeMethods: "[]" },
      f.deps,
    );
    assertEquals(item.outcome, "passed");
  }
  const f = fake();
  assertEquals(
    await runFromPhraseWith(
      { extension: "swamp/nope" },
      { smokeMethods: "[]" },
      f.deps,
    ),
    [],
  );
});

Deno.test("102-5: run takes any collective", async () => {
  const f = fake({
    registry: { "@webframp/github": { types: ["@webframp/github"] } },
  });
  const [item] = await go(f, { extension: "webframp/github" });
  assertEquals(item.outcome, "passed");
});

Deno.test("102-5: the phrase's method writes a result of the same shape", async () => {
  let written: unknown;
  await model.methods.runFromPhrase.execute({ extension: "webframp/github" }, {
    globalArgs: { smokeMethods: "[]" },
    writeResource: (_spec, name, data) => {
      written = data;
      return Promise.resolve({ name });
    },
  });
  const result: Result = ResultSchema.parse(written);
  assertEquals(result.args, args({ extension: "webframp/github" }));
  assertEquals(result.items[0].outcome, "refused");
});

// ---- Inputs and the setting -------------------------------------------------

Deno.test("extension or path, one of them", async () => {
  for (const a of [{}, { extension: H, path: "/tmp" }]) {
    const f = fake();
    await assertRejects(() => go(f, a), Error, "extension or path");
    assertEquals(f.calls, []);
  }
});

Deno.test("limitSeconds has bounds", () => {
  for (const limitSeconds of [0, -1, 1501]) {
    assertEquals(RunArgsSchema.safeParse({ limitSeconds }).success, false);
  }
});

Deno.test("names and versions that could be something else are refused", () => {
  assertEquals(extensionName(" @Puddleworks/Harvester "), H);
  assertEquals(extensionName("swamp/aws/ec2"), "@swamp/aws/ec2");
  for (const bad of ["", "harvester", "--force", "@a/../b", "a/b@1", "a//b"]) {
    assertThrows(() => extensionName(bad), Error, undefined, bad);
  }
  assertEquals(extensionVersion(""), "");
  assertEquals(extensionVersion("2026.12.18.5"), "2026.12.18.5");
  for (const bad of ["--force", "1 2", "a/b"]) {
    assertThrows(() => extensionVersion(bad), Error, undefined, bad);
  }
});

Deno.test("a smoke list with anything wrong in it is refused before a repo is made", async () => {
  const m = { extension: H, type: H, method: "report" };
  for (
    const list of [
      "",
      "not json",
      "{}",
      '["report"]',
      JSON.stringify([{ ...m, method: "--force" }]),
      JSON.stringify([{ ...m, type: "-x" }]),
      JSON.stringify([{ ...m, extension: "harvester" }]),
      JSON.stringify([{ ...m, inputs: "x" }]),
      JSON.stringify([{ ...m, input: {} }]),
    ]
  ) {
    const f = fake();
    await assertRejects(
      () => go(f, { extension: H }, list),
      Error,
      "smokeMethods",
      list,
    );
    assertEquals(f.calls, []);
  }
  assertEquals(parseSmokeMethods(JSON.stringify([m])), [{ ...m, inputs: {} }]);
});

// ---- The answer's text ------------------------------------------------------

Deno.test("text from swamp is put on one line, cut, and kept whole in the record", async () => {
  const long = `first\nsecond\u202e\u0007 ${"x".repeat(400)}`;
  const f = fake({
    on: (a) => a[1] === "create" ? json(1, { error: long }) : undefined,
  });
  const [item] = await go(f, { extension: H }, "[]");
  const line = item.text.split("\n").find((l) => l.startsWith("FAILED"));
  assertStringIncludes(line ?? "", "first second x");
  assert((line ?? "").length < MAX_ERROR + 80);
  assertEquals(item.steps[1].error, long);
  assertEquals(oneLine("a\u2066b\tc"), "ab c");
});

// ---- The real runner, with a stand-in swamp ---------------------------------

Deno.test("SWAMP_ variables that could point elsewhere are not passed on", () => {
  assertEquals(
    swampEnv({
      PATH: "/bin",
      HOME: "/h",
      SWAMP_REPO_DIR: "/real",
      SWAMP_SERVE_URL: "wss://x",
      SWAMP_DATASTORE: "d",
      SWAMP_API_KEY: "k",
      SWAMP_HOME: "/s",
    }),
    { PATH: "/bin", HOME: "/h", SWAMP_API_KEY: "k", SWAMP_HOME: "/s" },
  );
});

/** Runs `body` with a stand-in `swamp` script first on the PATH. */
async function withScript(
  script: string,
  body: (swamp: Swamp, dir: string) => Promise<void>,
) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "smoke-test-unit-bin-" }),
  );
  try {
    await Deno.writeTextFile(`${dir}/swamp`, `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
    const env = { PATH: `${dir}:/bin:/usr/bin`, SWAMP_REPO_DIR: "/real" };
    await body(makeRealSwamp(() => env), dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("swamp runs in the folder given, with --json and no telemetry", async () => {
  await withScript(
    'pwd; echo "$@"; echo "[$SWAMP_REPO_DIR]"; echo oops >&2; exit 3',
    async (swamp, dir) => {
      const r = await swamp(["a", "b c"], { cwd: dir, timeoutMs: 5000 });
      assertEquals(r, {
        code: 3,
        stdout: `${dir}\na b c --json --no-telemetry\n[]\n`,
        stderr: "oops\n",
        timedOut: false,
      });
    },
  );
});

Deno.test("at the time limit swamp and what it started are killed", async () => {
  await withScript(
    '(sleep 2; touch "$PWD/late") & wait',
    async (swamp, dir) => {
      const started = Date.now();
      const r = await swamp([], { cwd: dir, timeoutMs: 200 });
      assertEquals([r.code, r.timedOut], [null, true]);
      assert(Date.now() - started < 1500);
      await new Promise((go) => setTimeout(go, 2300));
      assertEquals(await exists(`${dir}/late`), false);
    },
  );
});

Deno.test("C4: what a finished swamp left running is killed, and its answer kept", async () => {
  await withScript(
    '(sleep 2; touch "$PWD/late") & echo done; exit 0',
    async (swamp, dir) => {
      const started = Date.now();
      const r = await swamp([], { cwd: dir, timeoutMs: 1500 });
      assertEquals([r.code, r.stdout, r.timedOut], [0, "done\n", false]);
      assert(Date.now() - started < 1000);
      await new Promise((go) => setTimeout(go, 2300));
      assertEquals(await exists(`${dir}/late`), false);
    },
  );
});

Deno.test("E1: what misses the first kill is killed by the next", async () => {
  await withScript("sleep 3 & echo done; exit 0", async (_, dir) => {
    let kills = 0;
    const swamp = makeRealSwamp(
      () => ({ PATH: `${dir}:/bin:/usr/bin` }),
      // As when a process is just starting: the first kill doesn't reach it.
      (pid, signal) => {
        if (++kills > 1) Deno.kill(pid, signal);
      },
    );
    const r = await swamp([], { cwd: dir, timeoutMs: 1500 });
    assertEquals([r.code, r.stdout, r.timedOut], [0, "done\n", false]);
    const after = kills;
    await new Promise((go) => setTimeout(go, 150));
    assertEquals(kills, after, "it goes on killing after the answer");
  });
});

Deno.test("a missing swamp is said plainly", async () => {
  const swamp = makeRealSwamp(() => ({ PATH: "/nowhere" }));
  const r = await swamp([], { cwd: "/", timeoutMs: 1000 });
  assertEquals(r.code, null);
  assertStringIncludes(r.stderr, "swamp");
  assertEquals(r.timedOut, false);
});
