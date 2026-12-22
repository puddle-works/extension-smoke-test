/**
 * Tests of the recipe's pattern and tag: what it answers, what it leaves
 * alone, and the name it passes on.
 *
 * @module
 */
import { assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

interface Workflow {
  tags: { puddlerouterRecipe: string };
  jobs: { steps: { task: { methodName: string } }[] }[];
}

const workflow = parse(
  await Deno.readTextFile(
    new URL(
      "../../workflows/workflow-extension-smoke-test-recipe.yaml",
      import.meta.url,
    ),
  ),
) as Workflow;
const tag = JSON.parse(workflow.tags.puddlerouterRecipe);
// As the recipe engine compiles it: the whole turn, in any letter case.
const pattern = new RegExp(`^(?:${tag.pattern})$`, "i");
const nameIn = (text: string) => pattern.exec(text)?.[1] ?? null;

Deno.test("the recipe answers both agreed phrases", () => {
  assertEquals(
    nameIn("smoke test puddleworks/harvester"),
    "puddleworks/harvester",
  );
  assertEquals(nameIn("smoke test puddleworks/capture"), "puddleworks/capture");
  assertEquals(nameIn("Smoke test puddleworks/capture"), "puddleworks/capture");
});

Deno.test("closing punctuation is allowed and not taken into the name", () => {
  for (const end of ["", ".", "...", "?", "!", " ?", "?!"]) {
    assertEquals(
      nameIn(`smoke test puddleworks/harvester${end}`),
      "puddleworks/harvester",
      end,
    );
  }
});

Deno.test("a name from another collective is taken, so that it is refused in words", () => {
  assertEquals(nameIn("smoke test webframp/github"), "webframp/github");
});

Deno.test("other sentences are left alone", () => {
  for (
    const text of [
      "smoke test",
      "smoke test harvester",
      "smoke test swamp/aws/ec2",
      "smoke test puddleworks/harvester and publish it",
      "run the smoke test puddleworks/harvester",
      "smoke tests puddleworks/harvester",
      "smoke test --force/x",
      "smoke test puddleworks/harvester@1",
    ]
  ) assertEquals(nameIn(text), null, text);
});

Deno.test("the recipe calls the phrase's method and shows its text, or the agreed empty answer", () => {
  assertEquals(workflow.jobs[0].steps[0].task.methodName, "runFromPhrase");
  assertEquals(tag.each, { path: "items", line: "{text}" });
  assertEquals(tag.template, "{lines}");
  assertEquals(tag.empty, "No such extension in the registry.");
  assertEquals(tag.inputs, { extension: { capture: 1, as: "repo" } });
  assertMatch(tag.source.url, /8ea690d9-2b76-44da-9de1-48d5fbb9844b$/);
  assertEquals(tag.source.version, 1);
});
