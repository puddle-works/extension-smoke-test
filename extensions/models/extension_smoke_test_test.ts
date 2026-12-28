/**
 * Tests for @puddleworks/extension-smoke-test.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./extension_smoke_test.ts";

/** Values for the required inputs. */
const REQUIRED = {};

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = { smokeMethods: "example" };

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/extension-smoke-test");
});

Deno.test("the manifest, the model and its last upgrade name the same version, so older instances migrate", async () => {
  const manifest = await Deno.readTextFile(
    new URL("../../manifest.yaml", import.meta.url),
  );
  const listed = manifest.match(/^version: "([0-9.]+)"$/m)?.[1];
  assertEquals(listed, model.version);
  // Read without the type, so a missing list fails here, not at type check.
  const upgrades = (model as {
    upgrades?: {
      toVersion: string;
      upgradeAttributes: (old: Record<string, unknown>) => unknown;
    }[];
  }).upgrades ?? [];
  assertEquals(upgrades.at(-1)?.toVersion, model.version);
  // 2026.12.26.1 was never published, so no instance has it: one upgrade
  // goes from the published 2026.12.22.1 to the published 2026.12.28.1,
  // and one from that to this version.
  assertEquals(model.version, "2026.12.28.2");
  assertEquals(upgrades.map((u) => u.toVersion), [
    "2026.12.28.1",
    model.version,
  ]);
  // 2026.12.22.1 is the published version; an instance made by it must
  // have an upgrade to run, and that upgrade keeps its settings as they were.
  const from = upgrades.filter((u) => u.toVersion > "2026.12.22.1");
  assertEquals(from.length > 0, true);
  assertEquals(
    from.map((u) => u.upgradeAttributes({ smokeMethods: "example" })),
    from.map(() => ({ smokeMethods: "example" })),
  );
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), [
    "extension",
    "limitSeconds",
    "path",
    "version",
  ]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), {
    extension: "",
    version: "",
    path: "",
    limitSeconds: 8,
  });
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["extension", 1],
    ["version", 1],
    ["path", 1],
    ["limitSeconds", 1.5],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("every setting must be set", () => {
  assertEquals(GlobalArgsSchema.safeParse({}).success, false);
  assertEquals(GlobalArgsSchema.safeParse(SETTINGS).success, true);
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});
