/**
 * Tests of `trial`: real git checkouts in temp folders, and a fake swamp that
 * knows which of its two environments, setup or scratch, ran each command.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { makeRealSwamp, type Swamp, swampEnv } from "./_lib/command.ts";
import { MOST_FILES, scratchEnv, TAIL_LINES, which } from "./_lib/trial.ts";
import {
  MOST_FILE_BYTES,
  MOST_TOTAL_BYTES,
  readAtMost,
  readContents,
} from "./_lib/extension.ts";
import type { TrialDeps } from "./_lib/trial.ts";
import {
  model,
  realTrialDeps,
  TrialArgsSchema,
  type TrialInput,
  type TrialItem,
  TrialResultSchema,
  trialWith,
} from "./extension_smoke_test.ts";

// ---- Checkouts --------------------------------------------------------------

const GIT_ENV = {
  PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await new Deno.Command("git", {
    args,
    cwd,
    clearEnv: true,
    env: GIT_ENV,
  }).output();
  const out = new TextDecoder().decode(r.stdout);
  if (!r.success) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`,
    );
  }
  return out.trim();
}

const temps: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix }));
  temps.push(dir);
  return dir;
}

/**
 * A checkout of an extension whose model file holds `marker`, committed; then
 * the file edited to say EDITED, and left uncommitted. Its path and commit.
 */
async function checkout(
  name: string,
  marker: string,
): Promise<{ path: string; commit: string }> {
  const path = await tempDir("trial-src-");
  await Deno.mkdir(`${path}/extensions/models`, { recursive: true });
  await Deno.writeTextFile(
    `${path}/manifest.yaml`,
    `name: "${name}"\nversion: "2026.12.26.1"\nmodels: ["m.ts"]\nworkflows: []\n`,
  );
  await Deno.writeTextFile(`${path}/.gitignore`, "*.log\n");
  await Deno.writeTextFile(`${path}/extensions/models/m.ts`, marker);
  await git(path, "init", "-q", "-b", "main");
  await git(path, "add", "-A");
  await git(path, "commit", "-q", "-m", "first");
  const commit = await git(path, "rev-parse", "HEAD");
  await Deno.writeTextFile(`${path}/extensions/models/m.ts`, "EDITED");
  return { path, commit };
}

// ---- A fake swamp -----------------------------------------------------------

type Which = "setup" | "scratch";
interface Call {
  which: Which;
  args: string[];
  /** The input file's contents, when one was given. */
  inputs: unknown;
}

interface World {
  /** Another answer to a command; undefined for the usual one. */
  on?: (
    args: string[],
    inputs: Record<string, unknown>,
  ) => { code: number; stdout?: string; stderr?: string } | undefined;
}

function fake(world: World = {}) {
  const calls: Call[] = [];
  const dirs: string[] = [];
  const workspaces = new Map<string, string>();
  /** What each linked source's model file says, by its manifest name. */
  const sources = new Map<string, string>();
  const pulled: string[] = [];
  const make = (which: Which): Swamp => async (args) => {
    const at = args.indexOf("--input-file");
    // A pipe or other non-file planted where an input file goes is not
    // opened, so the fake can't hang on it.
    const inputs = at < 0 || !(await Deno.lstat(args[at + 1])).isFile
      ? {}
      : JSON.parse(await Deno.readTextFile(args[at + 1]));
    calls.push({ which, args, inputs: at < 0 ? null : inputs });
    const ok = (body: unknown) => ({
      code: 0,
      stdout: JSON.stringify(body, null, 2),
      stderr: "",
      timedOut: false,
    });
    const given = world.on?.(args, inputs);
    if (given) {
      return {
        code: given.code,
        stdout: given.stdout ?? "",
        stderr: given.stderr ?? "",
        timedOut: false,
      };
    }
    const two = args.slice(0, 2).join(" ");
    if (two === "repo init") {
      workspaces.set("throwaway", args[2]);
      return ok({ workspace: { registered: true, name: "throwaway" } });
    }
    if (two === "workspace remove") {
      workspaces.delete(args[2]);
      return ok({ name: args[2] });
    }
    if (two === "workspace list") {
      return ok({
        workspaces: [...workspaces].map(([name, path]) => ({ name, path })),
      });
    }
    if (args.slice(0, 3).join(" ") === "extension source add") {
      const manifest = await Deno.readTextFile(`${args[3]}/manifest.yaml`);
      const name = manifest.match(/^name: "(.*)"$/m)?.[1] ?? "";
      sources.set(
        name,
        await Deno.readTextFile(`${args[3]}/extensions/models/m.ts`),
      );
      return ok({ added: args[3] });
    }
    if (two === "extension pull") {
      pulled.push(args[2]);
      return ok({ name: args[2] });
    }
    if (two === "behavior create") return ok({ name: args[3] });
    if (two === "behavior run") {
      const dep = sources.get("@puddleworks/dep") ??
        (pulled.some((p) => p.startsWith("@puddleworks/dep"))
          ? "PULLED"
          : null);
      if (args[3] === "useDep" && dep === null) {
        return {
          code: 1,
          stdout: "",
          stderr: JSON.stringify({ error: "type @puddleworks/dep is unknown" }),
          timedOut: false,
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify(
          {
            status: "succeeded",
            dataArtifacts: [{ name: `out-${JSON.stringify(inputs)}` }],
          },
          null,
          2,
        ),
        stderr: `code: ${sources.get("@puddleworks/fixture")}\ndep: ${dep}`,
        timedOut: false,
      };
    }
    if (two === "workflow run") {
      const n = (inputs as { n?: number }).n;
      return ok({
        status: "succeeded",
        jobs: [{
          steps: [{ dataArtifacts: [{ name: `answer-${n}` }] }],
        }],
      });
    }
    return ok({ status: "succeeded" });
  };
  const deps: TrialDeps = {
    swamp: make("setup"),
    scratch: make("scratch"),
    makeTempDir: async () => {
      const dir = await Deno.realPath(
        await Deno.makeTempDir({ prefix: "trial-unit-" }),
      );
      dirs.push(dir);
      return dir;
    },
  };
  return {
    calls,
    dirs,
    workspaces,
    deps,
    asked: (words: string) =>
      calls.filter((c) => `${c.args.join(" ")} `.startsWith(`${words} `)),
  };
}

type Fake = ReturnType<typeof fake>;

const go = async (f: Fake, a: TrialInput) =>
  await trialWith(TrialArgsSchema.parse(a), () => Promise.resolve(f.deps));

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function assertClean(f: Fake, item: TrialItem) {
  assertEquals(f.dirs.length, 1);
  assertEquals(await exists(f.dirs[0]), false, "the folder is still there");
  assertEquals([...f.workspaces], [], "the workspace entry is still there");
  assertEquals(item.folderRemoved, true);
  assertEquals(item.problems, []);
}

const FIXTURE = "@puddleworks/fixture";
const ONE = [{ name: "one", type: FIXTURE, settings: { mode: "fast" } }];
const RUN = (inputs = {}) => [{ method: "report", instance: "one", inputs }];

// ---- AC1: the commit, not the edit -------------------------------------------

Deno.test("AC1: a trial at a commit runs the committed code, not the uncommitted edit", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake();
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.outcome, "passed", item.text);
  assertStringIncludes(item.runs[0].outputTail, "code: COMMITTED");
  assertEquals(item.extension, FIXTURE);
  assertEquals(item.commit, src.commit);
  assertEquals(item.setup.map((s) => `${s.status} ${s.kind}`), [
    "passed export",
    "passed link",
    "passed create",
  ]);
  // Linked from the export under the temp folder, never from the checkout.
  const [added] = f.asked("extension source add");
  assert(added.args[3].startsWith(`${f.dirs[0]}/`), added.args[3]);
  assertEquals(
    await Deno.readTextFile(`${src.path}/extensions/models/m.ts`),
    "EDITED",
  );
  await assertClean(f, item);
});

Deno.test("AC1: without a commit, the folder is linked as it is, edit and all", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake();
  const item = await go(f, { path: src.path, instances: ONE, runs: RUN() });
  assertStringIncludes(item.runs[0].outputTail, "code: EDITED");
  assertEquals(f.asked("extension source add")[0].args[3], src.path);
  assertEquals(item.commit, null);
});

Deno.test("AC1: a commit from a checkout's subfolder exports that folder", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const outer = await tempDir("trial-mono-");
  await Deno.rename(src.path, `${outer}/ext`);
  // Its own .git would make it a nested repo; the outer one owns the files.
  await Deno.remove(`${outer}/ext/.git`, { recursive: true });
  await Deno.writeTextFile(`${outer}/ext/extensions/models/m.ts`, "COMMITTED");
  await git(outer, "init", "-q", "-b", "main");
  await git(outer, "add", "-A");
  await git(outer, "commit", "-q", "-m", "mono");
  const commit = await git(outer, "rev-parse", "HEAD");
  await Deno.writeTextFile(`${outer}/ext/extensions/models/m.ts`, "EDITED");
  const f = fake();
  const item = await go(f, {
    path: `${outer}/ext`,
    commit,
    instances: ONE,
    runs: RUN(),
  });
  assertEquals(item.setup[0].status, "passed", item.text);
  assertEquals(item.extension, FIXTURE, item.text);
  assertStringIncludes(item.runs[0].outputTail, "code: COMMITTED");
  assertEquals(item.source.unchanged, true);
});

Deno.test("AC1: a commit that isn't in the checkout fails its export, and nothing runs", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake();
  const item = await go(f, {
    path: src.path,
    commit: "0".repeat(40),
    instances: ONE,
    runs: RUN(),
  });
  assertEquals(item.setup.map((s) => `${s.status} ${s.kind}`), [
    "failed export",
  ]);
  assertStringIncludes(item.setup[0].error ?? "", "isn't in");
  assertEquals(item.runs, []);
  assertEquals(f.asked("behavior").length, 0);
  assertEquals(item.outcome, "failed");
  await assertClean(f, item);
});

// ---- AC2: what a method run records ------------------------------------------

Deno.test("AC2: a method run with inputs records its exit code, duration, output tail and data names", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake();
  const item = await go(f, {
    ...src,
    instances: ONE,
    runs: RUN({ x: "${{ env.HOME }}" }),
  });
  const [r] = item.runs;
  assertEquals(r.kind, "method");
  assertEquals(r.name, "report on one");
  assertEquals(r.input, null);
  assertEquals(r.exitCode, 0);
  assert(r.seconds >= 0);
  assertEquals(r.dataNames, ['out-{"x":"${{ env.HOME }}"}']);
  assertStringIncludes(r.outputTail, "code: COMMITTED");
  const [call] = f.asked("behavior run one report");
  assertEquals(call.which, "scratch");
  assertEquals(call.inputs, { x: "${{ env.HOME }}" });
  assertEquals(call.args.at(-1), "--literal-inputs");
  // The instance was made with its settings, typed as JSON.
  const [create] = f.asked(`behavior create ${FIXTURE} one`);
  assertEquals(create.which, "scratch");
  assertEquals(create.args.slice(4), ["--global-arg", 'mode:json="fast"']);
  assertMatch(
    item.text,
    /^passed {2}method report on one {2}exit 0, \d+\.\d s; data: out-/m,
  );
});

Deno.test("AC2: a failed run records its exit code and error, and keeps only the last lines", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const long = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n");
  const f = fake({
    on: (a) =>
      a[0] === "behavior" && a[1] === "run"
        ? { code: 3, stderr: `${long}\n{"error": "it broke"}` }
        : undefined,
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  const [r] = item.runs;
  assertEquals(r.exitCode, 3);
  assertEquals(r.error, "it broke");
  const lines = r.outputTail.split("\n");
  assertEquals(lines.length, TAIL_LINES);
  assertEquals(lines.at(-1), '{"error": "it broke"}');
  assertEquals(lines[0], `line ${50 - TAIL_LINES + 2}`);
  assertEquals(item.outcome, "failed");
  assertStringIncludes(item.text, "0 of 1 run passed");
  await assertClean(f, item);
});

// ---- AC3: a workflow over three inputs ---------------------------------------

Deno.test("AC3: a workflow over three inputs records each answer separately", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake();
  const item = await go(f, {
    ...src,
    runs: [{
      workflow: "@puddleworks/fixture-weekly",
      inputsList: [{ n: 1 }, { n: 2 }, { n: 3 }],
    }],
  });
  assertEquals(
    item.runs.map((r) => [r.kind, r.name, r.input, r.dataNames]),
    [1, 2, 3].map((n) => [
      "workflow",
      "@puddleworks/fixture-weekly",
      n,
      [`answer-${n}`],
    ]),
  );
  const calls = f.asked("workflow run @puddleworks/fixture-weekly");
  assertEquals(calls.map((c) => c.inputs), [{ n: 1 }, { n: 2 }, { n: 3 }]);
  assert(calls.every((c) => c.which === "scratch"));
  assert(calls.every((c) => !c.args.includes("--literal-inputs")));
  assertEquals(item.outcome, "passed", item.text);
});

Deno.test("AC3: one failed input doesn't stop the others", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a, inputs) =>
      a[0] === "workflow" && inputs.n === 2
        ? { code: 1, stderr: '{"error": "two is bad"}' }
        : undefined,
  });
  const item = await go(f, {
    ...src,
    runs: [{ workflow: "w", inputsList: [{ n: 1 }, { n: 2 }, { n: 3 }] }],
  });
  assertEquals(item.runs.map((r) => [r.input, r.exitCode, r.error]), [
    [1, 0, null],
    [2, 1, "two is bad"],
    [3, 0, null],
  ]);
});

// ---- AC4: dependency extensions -----------------------------------------------

Deno.test("AC4: a dependency at a commit is exported, linked and used", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const dep = await checkout("@puddleworks/dep", "DEP-COMMITTED");
  const runs = [{ method: "useDep", instance: "one" }];
  const without = fake();
  const failed = await go(without, { ...src, instances: ONE, runs });
  assertEquals(failed.runs[0].error, "type @puddleworks/dep is unknown");

  const f = fake();
  const item = await go(f, {
    ...src,
    dependencies: [{ path: dep.path, commit: dep.commit }],
    instances: ONE,
    runs,
  });
  assertEquals(item.runs[0].exitCode, 0, item.text);
  assertStringIncludes(item.runs[0].outputTail, "dep: DEP-COMMITTED");
  assertEquals(item.setup.map((s) => `${s.kind} ${s.name}`).slice(0, 2), [
    `export ${dep.path} at ${dep.commit}`,
    `link ${dep.path}`,
  ]);
  assertEquals(
    await Deno.readTextFile(`${dep.path}/extensions/models/m.ts`),
    "EDITED",
  );
});

Deno.test("AC4: a published dependency is pulled at its version, with the caller's sign-in", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake();
  const item = await go(f, {
    ...src,
    dependencies: [{ extension: "puddleworks/dep", version: "2026.12.1.1" }],
    instances: ONE,
    runs: [{ method: "useDep", instance: "one" }],
  });
  assertEquals(item.runs[0].exitCode, 0, item.text);
  const [pull] = f.asked("extension pull");
  assertEquals(pull.args, [
    "extension",
    "pull",
    "@puddleworks/dep@2026.12.1.1",
  ]);
  assertEquals(pull.which, "setup");
});

// ---- AC5: cleanup, even after a failure ----------------------------------------

Deno.test("AC5: a failed link removes the folder and its workspace entry, and runs nothing", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) =>
      a[1] === "source"
        ? { code: 1, stderr: '{"error": "bad source"}' }
        : undefined,
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.setup.at(-1)?.error, "bad source");
  assertEquals(f.asked("behavior").length, 0);
  await assertClean(f, item);
});

Deno.test("AC5: a run that throws still leaves nothing behind", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") throw new Error("crashed");
    },
  });
  await assertRejects(
    () => go(f, { ...src, instances: ONE, runs: RUN() }),
    Error,
    "crashed",
  );
  assertEquals(await exists(f.dirs[0]), false);
  assertEquals([...f.workspaces], []);
});

Deno.test("AC5: a workspace entry that can't be removed is reported with the folder", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) =>
      a[0] === "workspace" && a[1] === "remove"
        ? { code: 1, stderr: '{"error": "locked"}' }
        : undefined,
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.problems, [
    "its entry in swamp's workspace list is left: throwaway: locked",
  ]);
  assertEquals(item.outcome, "failed");
  assertStringIncludes(item.text, "Not cleaned up: its entry");
});

// ---- AC6: the source checkout --------------------------------------------------

Deno.test("AC6: an untouched checkout is reported unchanged, and its index isn't rewritten", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const index = `${src.path}/.git/index`;
  const before = await Deno.readFile(index);
  const mtime = (await Deno.stat(index)).mtime?.getTime();
  const f = fake();
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.source.unchanged, true);
  assertEquals(item.source.headBefore, src.commit);
  assertEquals(item.source.headAfter, src.commit);
  assertEquals(item.source.changes, []);
  assertStringIncludes(item.text, "The source checkout is unchanged");
  assertEquals(await Deno.readFile(index), before);
  assertEquals((await Deno.stat(index)).mtime?.getTime(), mtime);
});

Deno.test("AC6: a method that writes into the source is reported as changing it", async () => {
  for (const file of ["new.txt", "run.log"]) {
    const src = await checkout(FIXTURE, "COMMITTED");
    const f = fake({
      on: (a) => {
        if (a[0] === "behavior" && a[1] === "run") {
          Deno.writeTextFileSync(`${src.path}/${file}`, "written");
        }
        return undefined;
      },
    });
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.source.unchanged, false, file);
    assertEquals(
      item.source.changes,
      [`now: ${file === "run.log" ? "!!" : "??"} ${file}`],
    );
    assertEquals(item.outcome, "failed");
    assertStringIncludes(item.text, "The source checkout CHANGED");
  }
});

Deno.test("AC6: a method that commits in the source is reported as moving HEAD", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        new Deno.Command("git", {
          args: ["commit", "-q", "-am", "sneaky"],
          cwd: src.path,
          clearEnv: true,
          env: GIT_ENV,
        }).outputSync();
      }
      return undefined;
    },
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.source.unchanged, false);
  assertMatch(
    item.source.changes[0],
    /^HEAD moved from [0-9a-f]{40} to [0-9a-f]{40}$/,
  );
});

// ---- The runs' environment -------------------------------------------------------

const CALLER = {
  PATH: "/usr/local/bin:/usr/bin",
  HOME: "/home/someone",
  LC_ALL: "C.UTF-8",
  SWAMP_API_KEY: "key-value",
  SWAMP_API_KEY_FILE: "/k",
  SWAMP_SIGNIN_TOKEN: "token-value",
  SWAMP_CONFIG_DIR: "/cfg",
  GH_TOKEN: "gh-value",
  AWS_SECRET_ACCESS_KEY: "aws-value",
  SSH_AUTH_SOCK: "/agent",
};

Deno.test("The runs get no keys or tokens, and the stand-ins first on their PATH", () => {
  assertEquals(scratchEnv(CALLER, "/stand/ins"), {
    PATH: "/stand/ins:/usr/local/bin:/usr/bin",
    HOME: "/home/someone",
    LANG: "C.UTF-8",
    TZ: "UTC",
    SWAMP_CONFIG_DIR: "/cfg",
  });
  assertEquals(scratchEnv(CALLER, "").PATH, "/usr/local/bin:/usr/bin");
  // Setup keeps the caller's sign-in, as `run` always has.
  assertEquals(swampEnv(CALLER).SWAMP_API_KEY, "key-value");
});

Deno.test("A real scratch swamp: its own program, no key, stand-ins only on its PATH", async () => {
  const dir = await tempDir("trial-env-");
  const bin = `${dir}/bin`;
  await Deno.mkdir(bin);
  // A stand-in named swamp must not replace the real one.
  await Deno.writeTextFile(`${bin}/swamp`, "#!/bin/sh\necho SHADOW\n");
  await Deno.chmod(`${bin}/swamp`, 0o755);
  const real = `${dir}/real/swamp`;
  await Deno.mkdir(`${dir}/real`);
  await Deno.writeTextFile(real, "#!/bin/sh\nenv\n");
  await Deno.chmod(real, 0o755);
  // A relative PATH entry is skipped, even when it holds a swamp.
  const up = Deno.cwd().split("/").filter(Boolean).map(() => "..").join("/");
  assertEquals(await which("swamp", `${up}${bin}:${dir}/real:${bin}`), real);
  const caller = { ...CALLER, PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" };
  const scratch = makeRealSwamp(() => scratchEnv(caller, bin), Deno.kill, real);
  const r = await scratch(["behavior", "run"], { cwd: dir, timeoutMs: 5_000 });
  assertEquals(r.code, 0, r.stderr);
  const env = Object.fromEntries(
    r.stdout.trim().split("\n").map((
      l,
    ) => [l.split("=")[0], l.slice(l.indexOf("=") + 1)]),
  );
  assert(env.PATH.startsWith(`${bin}:`), env.PATH);
  for (
    const k of [
      "SWAMP_API_KEY",
      "SWAMP_API_KEY_FILE",
      "SWAMP_SIGNIN_TOKEN",
      "GH_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "SSH_AUTH_SOCK",
    ]
  ) {
    assertEquals(env[k], undefined, k);
  }
  assertEquals(env.HOME, "/home/someone");
  // The setup swamp is unchanged: the caller's sign-in reaches it.
  const setup = makeRealSwamp(() => caller, Deno.kill, real);
  const s = await setup(["repo", "init"], { cwd: dir, timeoutMs: 5_000 });
  assertStringIncludes(s.stdout, "SWAMP_API_KEY=key-value");
});

Deno.test("realTrialDeps runs the swamp on the caller's PATH, never a stand-in of that name", async () => {
  const dir = await tempDir("trial-deps-");
  const bin = `${dir}/bin`;
  await Deno.mkdir(bin);
  await Deno.mkdir(`${dir}/real`);
  await Deno.writeTextFile(`${bin}/swamp`, "#!/bin/sh\necho SHADOW\n");
  await Deno.writeTextFile(`${dir}/real/swamp`, "#!/bin/sh\necho REAL; env\n");
  await Deno.chmod(`${bin}/swamp`, 0o755);
  await Deno.chmod(`${dir}/real/swamp`, 0o755);
  const saved = Deno.env.toObject();
  Deno.env.set("PATH", `${dir}/real:${saved.PATH ?? "/usr/bin:/bin"}`);
  Deno.env.set("SWAMP_API_KEY", "key-value");
  try {
    const deps = await realTrialDeps(bin);
    const options = { cwd: dir, timeoutMs: 5_000 };
    const scratch = await deps.scratch(["behavior", "run"], options);
    assertStringIncludes(scratch.stdout, "REAL");
    assertStringIncludes(scratch.stdout, `PATH=${bin}:${dir}/real:`);
    assertEquals(scratch.stdout.includes("SWAMP_API_KEY"), false);
    const setup = await deps.swamp(["repo", "init"], options);
    assertStringIncludes(setup.stdout, "SWAMP_API_KEY=key-value");
    assertEquals(setup.stdout.includes(bin), false);
    await Deno.mkdir(`${dir}/empty`);
    Deno.env.set("PATH", `${dir}/empty`);
    await assertRejects(() => realTrialDeps(bin), Error, "swamp was not found");
  } finally {
    Deno.env.set("PATH", saved.PATH ?? "");
    if (saved.SWAMP_API_KEY === undefined) Deno.env.delete("SWAMP_API_KEY");
    else Deno.env.set("SWAMP_API_KEY", saved.SWAMP_API_KEY);
  }
});

Deno.test("AC9: a made-up token never reaches the runs, and the saved login still works", async () => {
  const dir = await tempDir("trial-ac9-");
  await Deno.mkdir(`${dir}/real`);
  await Deno.mkdir(`${dir}/cfg`);
  // A stand-in swamp that, like swamp, refuses to run without a saved login.
  await Deno.writeTextFile(
    `${dir}/real/swamp`,
    '#!/bin/sh\n[ -f "$SWAMP_CONFIG_DIR/login" ] || { echo "not signed in"; exit 3; }\nenv\n',
  );
  await Deno.chmod(`${dir}/real/swamp`, 0o755);
  const hex = crypto.randomUUID().replaceAll("-", "");
  const name = `MADE_UP_${hex.slice(0, 8).toUpperCase()}_TOKEN`;
  const value = `tok${hex}`;
  const saved = Deno.env.toObject();
  Deno.env.set("PATH", `${dir}/real:${saved.PATH ?? "/usr/bin:/bin"}`);
  Deno.env.set("SWAMP_CONFIG_DIR", `${dir}/cfg`);
  Deno.env.set(name, value);
  try {
    const deps = await realTrialDeps("");
    const options = { cwd: dir, timeoutMs: 5_000 };
    const before = await deps.scratch(["behavior", "run"], options);
    assertEquals(before.code, 3, "the stand-in needs the login");
    await Deno.writeTextFile(`${dir}/cfg/login`, "saved");
    const r = await deps.scratch(["behavior", "run"], options);
    assertEquals(r.code, 0, r.stdout);
    for (const s of [name, value]) {
      assertEquals(`${r.stdout}${r.stderr}`.includes(s), false, s);
    }
  } finally {
    Deno.env.delete(name);
    Deno.env.set("PATH", saved.PATH ?? "");
    if (saved.SWAMP_CONFIG_DIR === undefined) {
      Deno.env.delete("SWAMP_CONFIG_DIR");
    } else Deno.env.set("SWAMP_CONFIG_DIR", saved.SWAMP_CONFIG_DIR);
  }
});

// ---- Review 81ec4da: hostile output, the source, time, cleanup, status, env -----

/** A token in the caller's environment and one shaped like a GitHub token, both made now. */
function madeUpTokens() {
  const hex = crypto.randomUUID().replaceAll("-", "");
  return {
    name: `MADE_UP_${hex.slice(0, 8).toUpperCase()}_TOKEN`,
    known: `kv${hex}`,
    shaped: ["gh", "p_", hex.slice(0, 18), hex.slice(0, 18)].join(""),
  };
}

Deno.test("Finding 1: what a run or setup step prints can't put a key into the record, answer or error", async () => {
  const t = madeUpTokens();
  const leak = `${t.known} ${t.shaped} Authorization: Bearer ${t.known}`;
  Deno.env.set(t.name, t.known);
  try {
    for (const step of ["run", "create"]) {
      const src = await checkout(FIXTURE, "COMMITTED");
      const f = fake({
        on: (a) =>
          a[0] === "behavior" && a[1] === step
            ? {
              code: 1,
              stdout: JSON.stringify({
                status: "failed",
                dataArtifacts: [{ name: `out-${t.known}` }, {
                  name: `out-${t.shaped}`,
                }],
              }),
              stderr: `${JSON.stringify({ error: `bad ${leak}` })}\n${leak}`,
            }
            : undefined,
      });
      const item = await go(f, { ...src, instances: ONE, runs: RUN() });
      const all = JSON.stringify(item);
      for (const s of [t.known, t.shaped]) {
        assertEquals(all.includes(s), false, `${step}: ${s} in the record`);
      }
      assertStringIncludes(all, "[redacted]");
      assertEquals(item.outcome, "failed");
    }
    const src = await checkout(FIXTURE, "COMMITTED");
    const f = fake({
      on: (a) =>
        a[0] === "repo" && a[1] === "init"
          ? { code: 1, stderr: JSON.stringify({ error: `no: ${leak}` }) }
          : undefined,
    });
    const e = await assertRejects(() =>
      go(f, { ...src, instances: ONE, runs: RUN() })
    );
    const message = (e as Error).message;
    assertStringIncludes(message, "could not make the throwaway repo");
    for (const s of [t.known, t.shaped]) {
      assertEquals(message.includes(s), false, s);
    }
  } finally {
    Deno.env.delete(t.name);
  }
});

Deno.test("Finding 2: a run that rewrites an already-dirty, untracked or ignored file changes the source", async () => {
  for (const file of ["extensions/models/m.ts", "pre.txt", "pre.log"]) {
    const src = await checkout(FIXTURE, "COMMITTED");
    const at = `${src.path}/${file}`;
    if (!file.startsWith("ext")) await Deno.writeTextFile(at, "before");
    else await Deno.writeTextFile(at, "EDITED");
    const { atime, mtime } = await Deno.stat(at);
    const f = fake({
      on: (a) => {
        if (a[0] === "behavior" && a[1] === "run") {
          // Same size and same times: only the contents differ.
          Deno.writeTextFileSync(
            at,
            file.startsWith("ext") ? "edited" : "after!",
          );
          Deno.utimeSync(at, atime!, mtime!);
        }
        return undefined;
      },
    });
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.source.unchanged, false, file);
    assertEquals(item.source.changes, [`changed: ${file}`]);
    assertEquals(item.outcome, "failed");
  }
});

/**
 * Whether this run can read a file with no permissions at all, as root can,
 * including root inside `unshare -r`. Then no test can make a file
 * unreadable, so the test that needs one is reported as ignored, not passed.
 */
const READS_LOCKED = await (async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/p`, "x");
    await Deno.chmod(`${dir}/p`, 0o000);
    return await Deno.readTextFile(`${dir}/p`).then(() => true, () => false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
})();

Deno.test({
  name:
    "Finding 2: listed files that can't be compared make the check inconclusive, never unchanged",
  ignore: READS_LOCKED,
}, async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  await Deno.writeTextFile(`${src.path}/locked.txt`, "x");
  await Deno.chmod(`${src.path}/locked.txt`, 0o000);
  try {
    const item = await go(fake(), { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.source.unchanged, null);
    assertStringIncludes(
      item.source.changes.join("\n"),
      "the files git status lists weren't compared: locked.txt can't be read",
    );
    assertStringIncludes(item.text, "could not be checked");
    assertEquals(item.outcome, "failed");
  } finally {
    await Deno.chmod(`${src.path}/locked.txt`, 0o644);
  }
});

Deno.test("Finding 3: a git that hangs is stopped within the time limit, and nothing of it is left", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const dir = await tempDir("trial-slow-git-");
  await Deno.writeTextFile(
    `${dir}/git`,
    `#!/bin/sh\necho $$ >> "${dir}/pids"\nexec sleep 30\n`,
  );
  await Deno.chmod(`${dir}/git`, 0o755);
  const saved = Deno.env.get("PATH") ?? "/usr/bin:/bin";
  Deno.env.set("PATH", `${dir}:${saved}`);
  const since = Date.now();
  let item: TrialItem;
  try {
    item = await go(fake(), {
      path: src.path,
      instances: ONE,
      runs: RUN(),
      limitSeconds: 1,
    });
  } finally {
    Deno.env.set("PATH", saved);
  }
  assert(Date.now() - since < 3_000, `took ${Date.now() - since} ms`);
  assertEquals(item.source.unchanged, null);
  assertStringIncludes(item.source.changes.join("\n"), "not finished in time");
  assertEquals(item.outcome, "failed");
  const pids = (await Deno.readTextFile(`${dir}/pids`)).trim().split("\n");
  assert(pids.length >= 2, pids.join(","));
  for (const pid of pids) {
    let alive = true;
    try {
      Deno.kill(Number(pid), "SIGCONT");
    } catch {
      alive = false;
    }
    assertEquals(alive, false, `git ${pid} is still running`);
  }
});

Deno.test("Finding 4: a trial that throws still names what it couldn't clean up", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") throw new Error("crashed");
      if (a[0] === "workspace" && a[1] === "remove") {
        return { code: 1, stderr: '{"error": "locked"}' };
      }
    },
  });
  const e = await assertRejects(() =>
    go(f, { ...src, instances: ONE, runs: RUN() })
  );
  const message = (e as Error).message;
  assertStringIncludes(message, "crashed");
  assertStringIncludes(
    message,
    "its entry in swamp's workspace list is left: throwaway: locked",
  );
  assertStringIncludes(message, `the folder ${f.dirs[0]} was removed`);
});

Deno.test("Finding 4: a workspace list that can't be read is a cleanup problem, not a clean removal", async () => {
  for (const list of ["not json", '{"workspaces": "?"}']) {
    const src = await checkout(FIXTURE, "COMMITTED");
    const f = fake({
      on: (a) => {
        const two = a.slice(0, 2).join(" ");
        if (two === "repo init") return { code: 0, stdout: "{}" };
        if (two === "workspace list") return { code: 0, stdout: list };
      },
    });
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.problems, [
      "its entry in swamp's workspace list is left: swamp's workspace list could not be read",
    ], list);
    assertEquals(item.outcome, "failed");
  }
});

Deno.test("Finding 5: a run that exits 0 but doesn't report success has failed", async () => {
  const cases: [string, string][] = [
    [JSON.stringify({ status: "failed" }), 'reported status "failed"'],
    [JSON.stringify({ status: "running" }), 'reported status "running"'],
    ["done", "reported no status"],
    [
      `${JSON.stringify({ status: "succeeded" })}\n${
        JSON.stringify({ status: "failed" })
      }`,
      'reported status "failed"',
    ],
  ];
  for (const [stdout, why] of cases) {
    const src = await checkout(FIXTURE, "COMMITTED");
    const f = fake({
      on: (a) =>
        a[0] === "behavior" && a[1] === "run" ? { code: 0, stdout } : undefined,
    });
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.runs[0].exitCode, 0);
    assertStringIncludes(item.runs[0].error ?? "", why, stdout);
    assertEquals(item.outcome, "failed", stdout);
    assertStringIncludes(item.text, "FAILED  method report on one  exit 0");
  }
});

Deno.test("Finding 6: only known names with their expected values, and no value that looks like a key, reach the runs", () => {
  const t = madeUpTokens();
  const caller = {
    PATH: "/usr/bin",
    HOME: "/home/someone",
    LANG: t.known,
    LC_ALL: "en_GB.UTF-8",
    LC_CTYPE: "C",
    LC_SECRET: "C",
    LC_MESSAGES: "en_GB.UTF-8 x",
    TZ: "Europe/London",
    USER: t.shaped,
    TMPDIR: "relative/tmp",
    SWAMP_CONFIG_DIR: `/cfg/${t.shaped}`,
    SWAMP_CLUB_URL: `https://me:${t.known}@club.example`,
    [t.name]: t.known,
  };
  assertEquals(scratchEnv(caller, ""), {
    PATH: "/usr/bin",
    HOME: "/home/someone",
    LANG: "C.UTF-8",
    TZ: "UTC",
  });
});

// ---- Converge b759f58 (Y579) ------------------------------------------------------

Deno.test("Y579-1: the stored args, keys included, and errors before the trial carry no key", async () => {
  const t = madeUpTokens();
  Deno.env.set(t.name, t.known);
  const { behaviour } = await import("./extension_smoke_test.ts");
  const saved = behaviour.runTrial;
  try {
    const src = await checkout(FIXTURE, "COMMITTED");
    const item = await go(fake(), { ...src, instances: ONE, runs: RUN() });
    behaviour.runTrial = () => Promise.resolve(item);
    const written: unknown[] = [];
    await model.methods.trial.execute(
      TrialArgsSchema.parse({
        path: src.path,
        instances: [{
          name: "one",
          type: FIXTURE,
          settings: { [t.known]: "v", token: t.shaped },
        }],
        runs: [{ method: "report", instance: "one", inputs: { a: t.known } }],
      }),
      {
        globalArgs: { smokeMethods: "[]" },
        writeResource: (_s, name, data) => {
          written.push(data);
          return Promise.resolve({ name });
        },
      },
    );
    const stored = JSON.stringify(written);
    for (const s of [t.known, t.shaped]) {
      assertEquals(stored.includes(s), false, s);
    }
    assertStringIncludes(stored, "[redacted]");
    const e = await assertRejects(() =>
      go(fake(), { path: `/no/such/${t.known}`, instances: ONE, runs: RUN() })
    );
    assertEquals((e as Error).message.includes(t.known), false);
  } finally {
    behaviour.runTrial = saved;
    Deno.env.delete(t.name);
  }
});

Deno.test("Y579-1: a word that names itself a token and carries digits is blanked in output and data names", async () => {
  // Always with a digit, which the rule needs (N4).
  const word = ["TOKEN", "EXAMPLE", `${crypto.randomUUID().slice(0, 3)}7`].join(
    "_",
  );
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) =>
      a[0] === "behavior" && a[1] === "run"
        ? {
          code: 0,
          stdout: JSON.stringify({
            status: "succeeded",
            dataArtifacts: [{ name: `out-${word}` }],
          }),
          stderr: `using ${word}`,
        }
        : undefined,
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(JSON.stringify(item).includes(word), false);
});

Deno.test("Y579-2: a write to a tracked file marked assume-unchanged or skip-worktree changes the source", async () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const src = await checkout(FIXTURE, "COMMITTED");
    const file = "manifest.yaml";
    await git(src.path, "update-index", flag, file);
    const at = `${src.path}/${file}`;
    const f = fake({
      on: (a) => {
        if (a[0] === "behavior" && a[1] === "run") {
          Deno.writeTextFileSync(at, "\n", { append: true });
        }
        return undefined;
      },
    });
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.source.changes, [`changed: ${file}`], flag);
    assertEquals(item.source.unchanged, false, flag);
  }
});

Deno.test("Y579-3: a git whose shell starts a child that holds the pipes still ends within the limit", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const dir = await tempDir("trial-tree-git-");
  await Deno.writeTextFile(
    `${dir}/git`,
    `#!/bin/sh\necho $$ >> "${dir}/pids"\nsleep 30 &\necho $! >> "${dir}/pids"\nwait\n`,
  );
  await Deno.chmod(`${dir}/git`, 0o755);
  const saved = Deno.env.get("PATH") ?? "/usr/bin:/bin";
  Deno.env.set("PATH", `${dir}:${saved}`);
  const since = Date.now();
  let item: TrialItem;
  try {
    item = await go(fake(), {
      path: src.path,
      instances: ONE,
      runs: RUN(),
      limitSeconds: 1,
    });
  } finally {
    Deno.env.set("PATH", saved);
  }
  const took = Date.now() - since;
  assert(took < 1_500, `took ${took} ms`);
  assertEquals(item.source.unchanged, null);
  await new Promise((go) => setTimeout(go, 100));
  const pids = (await Deno.readTextFile(`${dir}/pids`)).trim().split("\n");
  assert(pids.length >= 4, pids.join(","));
  for (const pid of pids) {
    let alive = true;
    try {
      Deno.kill(Number(pid), "SIGCONT");
    } catch {
      alive = false;
    }
    assertEquals(alive, false, `${pid} is still running`);
  }
});

Deno.test("Y579-4: a listed entry for the repo with no name can't be removed, and list and remove share one budget", async () => {
  for (const entry of [{}, { name: 7 }]) {
    const src = await checkout(FIXTURE, "COMMITTED");
    let repo = "";
    const f = fake({
      on: (a) => {
        const two = a.slice(0, 2).join(" ");
        if (two === "repo init") {
          repo = a[2];
          return { code: 0, stdout: "{}" };
        }
        if (two === "workspace list") {
          return {
            code: 0,
            stdout: JSON.stringify({ workspaces: [{ ...entry, path: repo }] }),
          };
        }
      },
    });
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.problems, [
      "its entry in swamp's workspace list is left: swamp's workspace list could not be read",
    ], JSON.stringify(entry));
  }
  const src = await checkout(FIXTURE, "COMMITTED");
  let repo = "";
  const f = fake({
    on: (a) => {
      const two = a.slice(0, 2).join(" ");
      if (two === "repo init") {
        repo = a[2];
        return { code: 0, stdout: "{}" };
      }
      if (two === "workspace list") {
        return {
          code: 0,
          stdout: JSON.stringify({
            workspaces: [{ name: "throwaway", path: repo }],
          }),
        };
      }
    },
  });
  const given: [string, number][] = [];
  const inner = f.deps.swamp;
  f.deps.swamp = async (args, options) => {
    if (args[0] === "workspace") {
      given.push([args[1], options.timeoutMs]);
      if (args[1] === "list") await new Promise((go) => setTimeout(go, 1_500));
    }
    return await inner(args, options);
  };
  await go(f, { ...src, instances: ONE, runs: RUN() });
  // The early removal and the last one each list, then remove.
  for (let i = 0; i + 1 < given.length; i += 2) {
    assertEquals(given[i][0], "list");
    assertEquals(given[i + 1][0], "remove");
    assert(
      given[i + 1][1] <= given[i][1] - 1_400,
      `remove got ${given[i + 1][1]} ms after a list of 1.5 s with ${
        given[i][1]
      } ms`,
    );
  }
  assert(given.length >= 2, JSON.stringify(given));
});

Deno.test("Y579-5: a nested failed status fails the run, and the heading counts it", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) =>
      a[0] === "behavior" && a[1] === "run"
        ? {
          code: 0,
          stdout: JSON.stringify({
            status: "succeeded",
            jobs: [{ status: "succeeded", steps: [{ status: "failed" }] }],
          }),
        }
        : undefined,
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertStringIncludes(item.runs[0].error ?? "", 'reported status "failed"');
  assertEquals(item.outcome, "failed");
  assertStringIncludes(item.text, "0 of 1 run passed");
});

Deno.test("Y579-6: the runs get a fixed locale, and PATH and the stand-in folder go through the key check", async () => {
  const t = madeUpTokens();
  const caller = {
    PATH: `/usr/bin:/opt/${t.shaped}/bin:/bin`,
    HOME: "/home/someone",
    LANG: "en.USabcdef123456",
    LC_ALL: "en_GB.UTF-8",
  };
  const env = scratchEnv(caller, "/stand/ins");
  assertEquals(env.LANG, "C.UTF-8");
  assertEquals(env.LC_ALL, undefined);
  assertEquals(env.PATH, "/stand/ins:/usr/bin:/bin");
  const src = await checkout(FIXTURE, "COMMITTED");
  const bin = await tempDir("trial-bin-");
  await Deno.mkdir(`${bin}/${t.shaped}`);
  const f = fake();
  const e = await assertRejects(() =>
    go(f, {
      ...src,
      instances: ONE,
      runs: RUN(),
      binDir: `${bin}/${t.shaped}`,
    })
  );
  assertStringIncludes(
    (e as Error).message,
    "binDir looks like it holds a key",
  );
  assertEquals((e as Error).message.includes(t.shaped), false);
  assertEquals(f.dirs, []);
});

// ---- Refused before anything is made ---------------------------------------------

Deno.test("Anything not listed, or that could be read as an option, is refused before anything runs", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const cases: [Partial<TrialInput>, string][] = [
    [{ commit: src.commit.slice(0, 12) }, "is not a full commit ID"],
    [{ commit: src.commit.toUpperCase() }, "is not a full commit ID"],
    [
      { runs: [{ method: "report", instance: "two" }] },
      "is not one of the instances",
    ],
    [{ runs: [{ method: "report", workflow: "w" }] }, "a method or a workflow"],
    [{ runs: [{ workflow: "--json" }] }, "is not a workflow name"],
    [{ runs: [{ method: "-x", instance: "one" }] }, "is not a method name"],
    [
      { runs: [{ workflow: "w", inputs: { a: 1 }, inputsList: [{ a: 2 }] }] },
      "inputs or inputsList",
    ],
    [
      { instances: [{ name: "--x", type: FIXTURE, settings: {} }] },
      "is not an instance name",
    ],
    [
      { instances: [{ name: "one", type: "-t", settings: {} }] },
      "is not a type",
    ],
    [
      { instances: [{ name: "one", type: FIXTURE, settings: { "a=b": 1 } }] },
      "is not a setting name",
    ],
    [{ instances: [...ONE, ...ONE] }, "two instances are named one"],
    [{
      dependencies: [{
        path: src.path,
        commit: "",
        extension: "",
        version: "",
      }],
    }, "is not a full commit ID"],
    [{
      dependencies: [{
        path: "rel",
        commit: src.commit,
        extension: "",
        version: "",
      }],
    }, "must be a full path"],
    [{
      dependencies: [{
        path: src.path,
        commit: src.commit,
        extension: "a/b",
        version: "",
      }],
    }, "not both"],
    [{ binDir: "bin" }, "must be a full path"],
  ];
  for (const [more, message] of cases) {
    const f = fake();
    let made = false;
    await assertRejects(
      () =>
        trialWith(
          TrialArgsSchema.parse({ path: src.path, instances: ONE, ...more }),
          () => {
            made = true;
            return Promise.resolve(f.deps);
          },
        ),
      Error,
      message,
    );
    assertEquals([made, f.calls.length], [false, 0], message);
  }
  await assertRejects(
    () => go(fake(), { path: "relative" }),
    Error,
    "full path",
  );
});

// ---- The method ------------------------------------------------------------------

Deno.test("The trial method writes one trial record that fits its schema", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake();
  const item = await go(f, { ...src, instances: ONE, runs: RUN({ a: 1 }) });
  const { behaviour } = await import("./extension_smoke_test.ts");
  const saved = behaviour.runTrial;
  behaviour.runTrial = () => Promise.resolve(item);
  try {
    const written: unknown[] = [];
    const out = await model.methods.trial.execute(
      TrialArgsSchema.parse({ path: src.path }),
      {
        globalArgs: { smokeMethods: "[]" },
        writeResource: (spec, name, data) => {
          written.push([spec, name, data]);
          return Promise.resolve({ name });
        },
      },
    );
    assertEquals(out, { dataHandles: [{ name: "trial" }] });
    const [[spec, , data]] = written as [string, string, unknown][];
    assertEquals(spec, "trial");
    TrialResultSchema.parse(data);
  } finally {
    behaviour.runTrial = saved;
  }
});

globalThis.addEventListener("unload", () => {
  for (const t of temps) {
    try {
      Deno.removeSync(t, { recursive: true });
    } catch {
      // Gone already.
    }
  }
});

// ---- Y581: what Y579 left open -------------------------------------------------

Deno.test("Y581-1: a key that the output limit cuts through leaves none of it in the record", async () => {
  const t = madeUpTokens();
  Deno.env.set(t.name, t.known);
  try {
    for (
      const [key, stream] of [
        [t.known, "stdout"],
        [t.shaped, "stdout"],
        [t.known, "stderr"],
        [t.shaped, "stderr"],
      ]
    ) {
      const src = await checkout(FIXTURE, "COMMITTED");
      // One line, cut so that only the key's last 20 characters are kept.
      const text = `${key}${"B".repeat(1_999 - 20)}`;
      const f = fake({
        on: (a) =>
          a[0] === "behavior" && a[1] === "run"
            ? { code: 1, [stream]: text }
            : undefined,
      });
      const item = await go(f, { ...src, instances: ONE, runs: RUN() });
      assertStringIncludes(item.runs[0].outputTail, "[redacted]");
      assertEquals(
        JSON.stringify(item).includes(key.slice(-16)),
        false,
        "part of the key is kept",
      );
    }
  } finally {
    Deno.env.delete(t.name);
  }
});

Deno.test("Y581-2: a rewrite inside an untracked nested repository changes the source", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  await Deno.mkdir(`${src.path}/nested`);
  await git(`${src.path}/nested`, "init", "-q");
  // A link to its own folder: followed, the walk would never end.
  await Deno.symlink(".", `${src.path}/nested/loop`);
  const at = `${src.path}/nested/f.txt`;
  await Deno.writeTextFile(at, "before");
  const { atime, mtime } = await Deno.stat(at);
  const f = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        Deno.writeTextFileSync(at, "after!");
        Deno.utimeSync(at, atime!, mtime!);
      }
      return undefined;
    },
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.source.unchanged, false);
  assertEquals(item.source.changes, ["changed: nested/f.txt"]);
  assertEquals(item.outcome, "failed");
});

Deno.test("Y581-2: a write to a submodule its .gitmodules says to ignore changes the source", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const sub = `${src.path}/sub`;
  await Deno.mkdir(sub);
  await git(sub, "init", "-q", "-b", "main");
  await Deno.writeTextFile(`${sub}/f.txt`, "before");
  await git(sub, "add", "-A");
  await git(sub, "commit", "-q", "-m", "sub");
  await Deno.writeTextFile(
    `${src.path}/.gitmodules`,
    '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n',
  );
  await git(src.path, "add", ".gitmodules", "sub");
  await git(src.path, "commit", "-q", "-m", "add sub");
  const f = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        Deno.writeTextFileSync(`${sub}/f.txt`, "after!");
      }
      return undefined;
    },
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.source.unchanged, false);
  assertEquals(item.outcome, "failed");
});

Deno.test("Y581-3: a checkout file that never finishes reading is stopped within the time limit", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const fifo = `${src.path}/manifest.yaml`;
  await Deno.remove(fifo);
  const made = await new Deno.Command("mkfifo", { args: [fifo] }).output();
  assert(made.success, "mkfifo failed");
  // Lets a read that is still waiting end, so nothing is left open.
  // In a child with its own limit: opening a pipe with no reader waits.
  const unblock = async () => {
    await new Deno.Command("timeout", {
      args: ["1", "sh", "-c", ': > "$1"', "sh", fifo],
      stdout: "null",
      stderr: "null",
    }).output();
  };
  const f = fake();
  const since = Date.now();
  // After 5 s, unblock every waiting read, so a failing trial still ends.
  let guard: ReturnType<typeof setInterval> | undefined;
  const start = setTimeout(() => {
    guard = setInterval(unblock, 200);
  }, 5_000);
  let item: TrialItem;
  try {
    item = await go(f, {
      path: src.path,
      instances: ONE,
      runs: RUN(),
      limitSeconds: 1,
    });
  } finally {
    clearTimeout(start);
    clearInterval(guard);
  }
  const took = Date.now() - since;
  await unblock();
  assert(took < 3_000, `took ${took} ms`);
  assertEquals(item.setup.at(-1)?.kind, "link");
  assertStringIncludes(
    item.setup.at(-1)?.error ?? "",
    "manifest.yaml is not a regular file",
  );
  assertEquals(item.outcome, "failed");
  await assertClean(f, item);
});

Deno.test("Y581-4: a trial that throws still says how the source was left", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        Deno.writeTextFileSync(`${src.path}/extensions/models/m.ts`, "WRITTEN");
        throw new Error("crashed");
      }
    },
  });
  const e = await assertRejects(() =>
    go(f, { ...src, instances: ONE, runs: RUN() })
  );
  const message = (e as Error).message;
  assertStringIncludes(message, "crashed");
  assertStringIncludes(message, "Source: changed: extensions/models/m.ts");
});

Deno.test("Y581-5: an exit-0 answer that names an error has failed, in a run or a setup step", async () => {
  const cases: [string, string][] = [
    [JSON.stringify({ status: "succeeded", error: "boom" }), "boom"],
    [
      `${JSON.stringify({ status: "succeeded" })}\n${
        JSON.stringify({ error: "later" })
      }`,
      "later",
    ],
    [
      JSON.stringify({
        status: "succeeded",
        jobs: [{ status: "succeeded", error: { message: "inner" } }],
      }),
      "inner",
    ],
  ];
  for (const [stdout, why] of cases) {
    const src = await checkout(FIXTURE, "COMMITTED");
    const f = fake({
      on: (a) =>
        a[0] === "behavior" && a[1] === "run" ? { code: 0, stdout } : undefined,
    });
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertStringIncludes(item.runs[0].error ?? "", why, stdout);
    assertEquals(item.outcome, "failed", stdout);
    assertStringIncludes(item.text, "0 of 1 run passed");
  }
  const src = await checkout(FIXTURE, "COMMITTED");
  const f = fake({
    on: (a) =>
      a[0] === "behavior" && a[1] === "create"
        ? { code: 0, stdout: JSON.stringify({ error: "no such type" }) }
        : undefined,
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.setup.at(-1)?.kind, "create");
  assertEquals(item.setup.at(-1)?.error, "no such type");
  assertEquals(item.runs, []);
  assertEquals(item.outcome, "failed");
  const dep = await checkout(FIXTURE, "COMMITTED");
  const g = fake({
    on: (a) =>
      a[0] === "extension" && a[1] === "pull"
        ? { code: 0, stdout: JSON.stringify({ error: "not published" }) }
        : undefined,
  });
  const pulled = await go(g, {
    ...dep,
    dependencies: [{ extension: "puddleworks/dep" }],
    instances: ONE,
    runs: RUN(),
  });
  assertEquals(pulled.setup[0].kind, "pull");
  assertEquals(pulled.setup[0].error, "not published");
  assertEquals(pulled.runs, []);
  assertEquals(pulled.outcome, "failed");
});

Deno.test("Y581-6: the runs get a fixed time zone, whatever the caller's holds", () => {
  const t = madeUpTokens();
  const env = scratchEnv({ PATH: "/usr/bin", TZ: `${t.known}A1b2C3d4` }, "");
  assertEquals(env.TZ, "UTC");
  assertEquals(JSON.stringify(env).includes(t.known), false);
});

Deno.test("Y581-1: text in the record that swamp didn't print, such as the checkout path, is blanked too", async () => {
  const t = madeUpTokens();
  const src = await checkout(FIXTURE, "COMMITTED");
  const at = `${src.path}/${t.shaped}`;
  await Deno.rename(src.path, `${src.path}-x`);
  await Deno.mkdir(src.path);
  await Deno.rename(`${src.path}-x`, at);
  const item = await go(fake(), {
    ...src,
    path: at,
    instances: ONE,
    runs: RUN(),
  });
  assertEquals(JSON.stringify(item).includes(t.shaped), false);
  assertStringIncludes(item.path, "[redacted]");
});

// ---- Y607: the review of 941e7ff ----------------------------------------------

/** A run that prints this, exiting 0. */
const printing = (stdout: string) =>
  fake({
    on: (a) =>
      a[0] === "behavior" && a[1] === "run" ? { code: 0, stdout } : undefined,
  });

Deno.test("Y607-F1: a status or error in the data a method wrote is its own, not swamp's", async () => {
  for (
    const out of [
      { status: "agreed" },
      { status: "succeeded", error: "upstream answered 503" },
      { steps: [{ status: "failed", error: "theirs" }] },
    ]
  ) {
    const stdout = JSON.stringify({
      status: "succeeded",
      dataArtifacts: [{ name: "request", attributes: out }],
    });
    const src = await checkout(FIXTURE, "COMMITTED");
    const item = await go(printing(stdout), {
      ...src,
      instances: ONE,
      runs: RUN(),
    });
    assertEquals(item.runs[0].error, null, stdout);
    assertEquals(item.outcome, "passed", stdout);
  }
});

Deno.test("Y607-F1: an error of null, false, empty text or an empty object or list is no error", async () => {
  for (const error of [null, false, "", {}, []]) {
    const stdout = JSON.stringify({ status: "succeeded", error });
    const src = await checkout(FIXTURE, "COMMITTED");
    const item = await go(printing(stdout), {
      ...src,
      instances: ONE,
      runs: RUN(),
    });
    assertEquals(item.runs[0].error, null, stdout);
  }
});

Deno.test("Y607-F6: an error counts only in an object that has a status itself", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const stdout = JSON.stringify({
    status: "succeeded",
    result: { error: "a field of the answer" },
  });
  const item = await go(printing(stdout), {
    ...src,
    instances: ONE,
    runs: RUN(),
  });
  assertEquals(item.runs[0].error, null);
});

Deno.test("Y607-F2: an ignored nested repository is not walked, however many files it has", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  await Deno.writeTextFile(`${src.path}/.gitignore`, "*.log\n.worktrees/\n");
  await git(src.path, "add", ".gitignore");
  await git(src.path, "commit", "-q", "-m", "ignore worktrees");
  const w = `${src.path}/.worktrees/w`;
  await Deno.mkdir(w, { recursive: true });
  await git(w, "init", "-q");
  for (let i = 0; i <= MOST_FILES; i++) {
    await Deno.writeTextFile(`${w}/f${i}`, "x");
  }
  const item = await go(fake(), { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.source.unchanged, true, item.source.changes.join("\n"));
});

Deno.test("Y607-F3: a manifest that is a device, or a file over the size limit, is refused without reading it", async () => {
  {
    const src = await checkout(FIXTURE, "COMMITTED");
    await Deno.remove(`${src.path}/manifest.yaml`);
    await Deno.symlink("/dev/null", `${src.path}/manifest.yaml`);
    // The folder as it is, not the commit.
    const item = await go(fake(), {
      path: src.path,
      instances: ONE,
      runs: RUN(),
    });
    assertStringIncludes(
      item.setup.at(-1)?.error ?? "",
      "manifest.yaml is not a regular file",
    );
  }
  {
    const src = await checkout(FIXTURE, "COMMITTED");
    await Deno.writeTextFile(
      `${src.path}/extensions/models/m.ts`,
      "x".repeat(MOST_FILE_BYTES + 1),
    );
    // The folder as it is, not the commit.
    const item = await go(fake(), {
      path: src.path,
      instances: ONE,
      runs: RUN(),
    });
    assertStringIncludes(item.setup.at(-1)?.error ?? "", "m.ts is larger than");
    assertEquals(item.runs, []);
  }
});

Deno.test("Y607-F3: a pipe planted where a later input file goes can't hold the trial", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  let planted = "";
  const f = fake({
    on: (a) => {
      const at = a.indexOf("--input-file");
      if (a[0] === "behavior" && a[1] === "run" && !planted && at >= 0) {
        planted = a[at + 1].replace(/inputs-1\.json$/, "inputs-2.json");
        // Fails when the file is already there, as it should be.
        new Deno.Command("mkfifo", { args: [planted] }).outputSync();
      }
      return undefined;
    },
  });
  // A reader in a child with its own limit, so a trial that waits to write
  // into the pipe still ends and the test reports it.
  const drain = () =>
    new Deno.Command("timeout", {
      args: ["1", "sh", "-c", 'cat "$1" > /dev/null', "sh", planted],
      stdout: "null",
      stderr: "null",
    }).output();
  let guard: ReturnType<typeof setInterval> | undefined;
  const start = setTimeout(() => {
    guard = setInterval(drain, 200);
  }, 5_000);
  const since = Date.now();
  try {
    await go(f, {
      ...src,
      instances: ONE,
      runs: [{
        method: "report",
        instance: "one",
        inputsList: [{ n: 1 }, { n: 2 }],
      }],
      limitSeconds: 3,
    });
  } finally {
    clearTimeout(start);
    clearInterval(guard);
  }
  const took = Date.now() - since;
  assert(took < 3_000, `took ${took} ms`);
  assertEquals(f.asked("behavior run").map((c) => c.inputs), [{ n: 1 }, {
    n: 2,
  }]);
});

Deno.test("Y607-F4: a git that leaves a child of another session holding its output still ends the trial", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const dir = await tempDir("trial-setsid-git-");
  await Deno.writeTextFile(
    `${dir}/git`,
    // Always forks, so the sleeper is in a session of its own and holds
    // git's stderr after git has ended. git waits for the sleeper's pid,
    // which it writes only once it has its own session: until then it is in
    // git's group, which the trial kills as soon as git ends.
    [
      "#!/bin/sh",
      `echo call >> "${dir}/calls"`,
      `n=$(cat "${dir}/pids" 2>/dev/null | wc -l)`,
      `setsid -f sh -c 'echo $$ >> "$1"; exec sleep 8' sh "${dir}/pids" </dev/null >/dev/null`,
      `while [ "$(cat "${dir}/pids" 2>/dev/null | wc -l)" -le "$n" ]; do sleep 0.01; done`,
      "exit 0",
      "",
    ].join("\n"),
  );
  await Deno.chmod(`${dir}/git`, 0o755);
  const saved = Deno.env.get("PATH") ?? "/usr/bin:/bin";
  Deno.env.set("PATH", `${dir}:${saved}`);
  const since = Date.now();
  const lines = (f: string) =>
    Deno.readTextFile(`${dir}/${f}`).then(
      (t) => t.split("\n").filter((l) => l !== ""),
      (e) => e instanceof Deno.errors.NotFound ? [] : Promise.reject(e),
    );
  let item: TrialItem;
  let pids: string[] = [];
  try {
    item = await go(fake(), {
      path: src.path,
      instances: ONE,
      runs: RUN(),
      limitSeconds: 2,
    });
  } finally {
    Deno.env.set("PATH", saved);
    pids = await lines("pids");
    for (const pid of pids) {
      try {
        Deno.kill(Number(pid), "SIGKILL");
      } catch {
        // Gone already.
      }
    }
  }
  assert(Date.now() - since < 3_500, `took ${Date.now() - since} ms`);
  // Every call left a sleeper in its own session, as the test needs.
  const calls = (await lines("calls")).length;
  assert(calls > 0, "git never ran");
  assertEquals(pids.length, calls, "a sleeper died before it had its session");
  assertEquals(item.source.unchanged, null);
  assertStringIncludes(item.source.changes.join("\n"), "not finished in time");
});

Deno.test("Y607-F8: the source check runs no fsmonitor or clean filter the checkout configures", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const dir = await tempDir("trial-hooks-");
  await Deno.writeTextFile(`${src.path}/.gitattributes`, "*.txt filter=x\n");
  await Deno.writeTextFile(`${src.path}/a.txt`, "one\n");
  await git(src.path, "add", ".gitattributes", "a.txt");
  await git(src.path, "commit", "-q", "-m", "attributes");
  await Deno.writeTextFile(
    `${dir}/fsmonitor`,
    `#!/bin/sh\ntouch "${dir}/fsmonitor-ran"\nexit 1\n`,
  );
  await Deno.chmod(`${dir}/fsmonitor`, 0o755);
  await git(src.path, "config", "core.fsmonitor", `${dir}/fsmonitor`);
  await git(
    src.path,
    "config",
    "filter.x.clean",
    `sh -c 'touch "${dir}/clean-ran"; cat'`,
  );
  // A new time, so git reads the file again through its filter.
  await Deno.utime(`${src.path}/a.txt`, 1_000_000, 1_000_000);
  const item = await go(fake(), { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.source.headBefore !== null, true);
  const ran = [];
  for (const m of ["fsmonitor-ran", "clean-ran"]) {
    try {
      await Deno.lstat(`${dir}/${m}`);
      ran.push(m);
    } catch {
      // Not run.
    }
  }
  assertEquals(ran, []);
});

// ---- Y623: the review of 06fe769 ----------------------------------------------

Deno.test("Y623-B1: a filter driver whose name can't be given an override never runs: a trial at a commit is refused, and one of the folder can't be checked", async () => {
  const enc = (t: string) => new TextEncoder().encode(t);
  // = and no name can't be written as a -c; U+2028 and U+2029 end a line
  // for a pattern; a byte that isn't UTF-8 can't be decoded back (N1).
  const names: [string, Uint8Array][] = [
    ["a=b", enc("a=b")],
    ["empty", enc("")],
    ["U+2028", enc("a\u2028b")],
    ["U+2029", enc("a\u2029b")],
    ["byte ff", new Uint8Array([0x61, 0xff, 0x62])],
  ];
  for (const [label, name] of names) {
    const src = await checkout(FIXTURE, "COMMITTED");
    const dir = await tempDir("trial-hooks-");
    // Written as bytes, so every name reaches git exactly.
    await Deno.writeFile(
      `${src.path}/.gitattributes`,
      new Uint8Array([...enc("*.txt filter="), ...name, ...enc("\n")]),
    );
    await Deno.writeTextFile(`${src.path}/a.txt`, "one\n");
    await git(src.path, "add", ".gitattributes", "a.txt");
    await git(src.path, "commit", "-q", "-m", "attributes");
    await Deno.writeFile(
      `${src.path}/.git/config`,
      new Uint8Array([
        ...enc('[filter "'),
        ...name,
        ...enc(`"]\n\tclean = sh -c 'touch ${dir}/clean-ran; cat'\n`),
      ]),
      { append: true },
    );
    // A new time, so git reads the file again through its filter.
    await Deno.utime(`${src.path}/a.txt`, 1_000_000, 1_000_000);
    const why = "can't be switched off";
    await assertRejects(
      () => go(fake(), { ...src, instances: ONE, runs: RUN() }),
      Error,
      why,
      label,
    );
    // The folder as it is, not the commit.
    const item = await go(fake(), {
      path: src.path,
      instances: ONE,
      runs: RUN(),
    });
    assertEquals(item.source.unchanged, null, label);
    assertStringIncludes(item.source.changes.join("\n"), why, label);
    let ran = false;
    try {
      await Deno.lstat(`${dir}/clean-ran`);
      ran = true;
    } catch {
      // Not run.
    }
    assertEquals(ran, false, label);
  }
});

Deno.test("Y623-B2: files the manifest lists are refused once they come to more than the total limit", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const names = ["m.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
  await Deno.writeTextFile(
    `${src.path}/manifest.yaml`,
    `name: "${FIXTURE}"\nversion: "1"\nmodels: ${
      JSON.stringify(names)
    }\nworkflows: []\n`,
  );
  // Each within the limit for one file; together more than the total.
  for (const n of names) {
    await Deno.writeTextFile(
      `${src.path}/extensions/models/${n}`,
      "x".repeat(MOST_FILE_BYTES),
    );
  }
  assert(names.length * MOST_FILE_BYTES > MOST_TOTAL_BYTES);
  const item = await go(fake(), {
    path: src.path,
    instances: ONE,
    runs: RUN(),
  });
  assertStringIncludes(
    item.setup.at(-1)?.error ?? "",
    `more than ${MOST_TOTAL_BYTES} bytes in all`,
  );
  assertEquals(item.runs, []);
});

Deno.test("Y623-B2: a file the manifest lists twice is read once", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  await Deno.writeTextFile(
    `${src.path}/manifest.yaml`,
    `name: "${FIXTURE}"\nversion: "1"\nmodels: [${
      Array(8).fill('"m.ts"').join(", ")
    }]\nworkflows: []\n`,
  );
  await Deno.writeTextFile(
    `${src.path}/extensions/models/m.ts`,
    "x".repeat(MOST_FILE_BYTES),
  );
  const contents = await readContents(src.path);
  assertEquals(contents.models.map((m) => m.file), ["m.ts"]);
});

Deno.test("Y623-L4: a file bigger than the size it was found at is refused as changed", async () => {
  const dir = await tempDir("trial-read-");
  await Deno.writeTextFile(`${dir}/f`, "0123456789");
  await assertRejects(
    () => readAtMost(`${dir}/f`, "f", 4),
    Error,
    "f changed while it was read",
  );
  assertEquals(
    new TextDecoder().decode(await readAtMost(`${dir}/f`, "f", 10)),
    "0123456789",
  );
});

Deno.test("Y607-F2: a rewrite in a submodule that was already changed changes the source", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const sub = `${src.path}/sub`;
  await Deno.mkdir(sub);
  await git(sub, "init", "-q", "-b", "main");
  await Deno.writeTextFile(`${sub}/f.txt`, "before");
  await git(sub, "add", "-A");
  await git(sub, "commit", "-q", "-m", "sub");
  await Deno.writeTextFile(
    `${src.path}/.gitmodules`,
    '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n',
  );
  await git(src.path, "add", ".gitmodules", "sub");
  await git(src.path, "commit", "-q", "-m", "add sub");
  // Changed before the trial, so status lists the submodule the same way after.
  const at = `${sub}/f.txt`;
  await Deno.writeTextFile(at, "edited");
  const { atime, mtime } = await Deno.stat(at);
  const f = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        Deno.writeTextFileSync(at, "after!");
        Deno.utimeSync(at, atime!, mtime!);
      }
      return undefined;
    },
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.source.unchanged, false);
  assertEquals(item.source.changes, ["changed: sub/f.txt"]);
});

// ---- AC5: what a run leaves behind can't keep the folder ---------------------

Deno.test({
  name:
    "AC5: a run that leaves a folder without write permission still has the temporary folder removed",
  // Root can delete in any folder, so only an ordinary user sees the fault.
  ignore: READS_LOCKED,
}, async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const f: Fake = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        const locked = `${f.dirs[0]}/repo/locked`;
        Deno.mkdirSync(`${locked}/inner/deeper`, { recursive: true });
        Deno.writeTextFileSync(`${locked}/inner/deeper/f.txt`, "x");
        Deno.chmodSync(`${locked}/inner/deeper`, 0o500);
        Deno.chmodSync(`${locked}/inner`, 0o000);
        Deno.chmodSync(locked, 0o500);
      }
      return undefined;
    },
  });
  const item = await go(f, { ...src, instances: ONE, runs: RUN() });
  assertEquals(item.outcome, "passed", item.text);
  await assertClean(f, item);
});

Deno.test("AC5: making folders writable for the cleanup never follows a link out of the temporary folder", async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const outside = await tempDir("trial-outside-");
  Deno.mkdirSync(`${outside}/kept`);
  Deno.writeTextFileSync(`${outside}/kept/f.txt`, "outside");
  Deno.chmodSync(`${outside}/kept`, 0o500);
  const f: Fake = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        const repo = `${f.dirs[0]}/repo`;
        Deno.symlinkSync(`${outside}/kept`, `${repo}/out`);
        Deno.mkdirSync(`${repo}/locked`);
        Deno.symlinkSync(`${outside}/kept`, `${repo}/locked/out`);
        Deno.chmodSync(`${repo}/locked`, 0o500);
      }
      return undefined;
    },
  });
  try {
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    await assertClean(f, item);
    assertEquals((await Deno.stat(`${outside}/kept`)).mode! & 0o777, 0o500);
    assertEquals(await Deno.readTextFile(`${outside}/kept/f.txt`), "outside");
  } finally {
    await Deno.chmod(`${outside}/kept`, 0o700);
  }
});

/**
 * A fake whose method run starts a loop in a session of its own that makes
 * the scratch repo again every 50 ms, working in `where` ("inside": the
 * scratch repo; "outside": /). Its pid is written to `pids`.
 */
function fakeWithSurvivor(where: "inside" | "outside", pids: string): Fake {
  const f: Fake = fake({
    on: (a) => {
      if (a[0] === "behavior" && a[1] === "run") {
        const repo = `${f.dirs[0]}/repo`;
        const cd = where === "inside" ? '"$1"' : "/";
        new Deno.Command("setsid", {
          args: [
            "-f",
            "sh",
            "-c",
            `echo $$ >> "$2"; cd ${cd}; while :; do mkdir -p "$1/back" 2>/dev/null; sleep 0.05; done`,
            "sh",
            repo,
            pids,
          ],
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).outputSync();
        const until = Date.now() + 2000;
        while (Date.now() < until) {
          try {
            if (Deno.readTextFileSync(pids).trim() !== "") break;
          } catch {
            // Not written yet.
          }
        }
      }
      return undefined;
    },
  });
  return f;
}

/**
 * Whether this run may read /proc, which Deno allows only with all
 * permissions. Only then can the trial find what works in its folder.
 */
const READS_PROC = await (async () => {
  try {
    for await (const _ of Deno.readDir("/proc")) return true;
    return true;
  } catch {
    return false;
  }
})();

function killAll(pids: string) {
  let text = "";
  try {
    text = Deno.readTextFileSync(pids);
  } catch {
    return;
  }
  for (const pid of text.split("\n").filter((l) => l !== "")) {
    try {
      Deno.kill(Number(pid), "SIGKILL");
    } catch {
      // Gone already.
    }
  }
}

Deno.test({
  name:
    "AC5: a process a run started in a session of its own, working in the temporary folder, is stopped when /proc can be read, and reported when not",
  ignore: Deno.build.os !== "linux",
}, async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const pids = `${await tempDir("trial-survivor-")}/pids`;
  const f = fakeWithSurvivor("inside", pids);
  try {
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    if (READS_PROC) {
      await assertClean(f, item);
      await new Promise((go) => setTimeout(go, 400));
      assertEquals(await exists(f.dirs[0]), false, "it was made again");
    } else {
      assertEquals(item.folderRemoved, false);
      assertEquals(item.problems.length, 1, item.problems.join("\n"));
      assertStringIncludes(item.problems[0], "made again");
    }
  } finally {
    killAll(pids);
    await new Promise((go) => setTimeout(go, 100));
    await Deno.remove(f.dirs[0], { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name:
    "AC5: a process in a session of its own that makes the folder again from elsewhere is reported, never called removed",
  ignore: Deno.build.os !== "linux",
}, async () => {
  const src = await checkout(FIXTURE, "COMMITTED");
  const pids = `${await tempDir("trial-survivor-")}/pids`;
  const f = fakeWithSurvivor("outside", pids);
  try {
    const item = await go(f, { ...src, instances: ONE, runs: RUN() });
    assertEquals(item.folderRemoved, false);
    assertEquals(item.outcome, "failed");
    assertEquals(item.problems.length, 1, item.problems.join("\n"));
    assertStringIncludes(item.problems[0], `the folder ${f.dirs[0]} is left`);
    assertStringIncludes(item.problems[0], "made again");
  } finally {
    killAll(pids);
    await new Promise((go) => setTimeout(go, 100));
    await Deno.remove(f.dirs[0], { recursive: true }).catch(() => {});
  }
});
