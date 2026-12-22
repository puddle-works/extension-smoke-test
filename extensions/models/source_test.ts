/**
 * Tests of how a model file's type is read from its source.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { readSource } from "./_lib/source.ts";

const typeOf = (source: string) => readSource(source).type;

Deno.test("D2: the type is the model's own key, whatever stands before it", () => {
  for (
    const before of [
      'relations: [{ type: "command/shell" }],',
      "schema: z.object({ type: z.string() }),",
      'description: "by type, size", ',
      'description: `by type: ${f({ type: "a/b" })}, size`,',
      "quoted: `'${x.replace(/'/g, `'\\\\''`)}'`,",
      '// type: "command/shell",\n',
      '/* type: "command/shell", */',
      "pattern: /[\"'`{]type: x,/g,",
      "half: (a + b) / 2, other: c / d,",
      '"kind": { type },',
      "note: 'it\\'s type: \"command/shell\",',",
      "pick: (type: string) => type,",
      'type2: "command/shell", mytype: "command/shell",',
    ]
  ) {
    for (const word of ["model", "behavior"]) {
      assertEquals(
        typeOf(`export const ${word} = {\n  ${before} type: "@a/b",\n};`),
        "@a/b",
        before,
      );
    }
  }
});

Deno.test("D2: a type is text or a constant of the file, in each way of writing it", () => {
  for (
    const source of [
      'export const model = { type: "@a/b" };',
      "export const model = { 'type': '@a/b' };",
      "export const model = { type: `@a/b` as const, };",
      'export const model: Model<{ type: "x/y" }> = { type: "@a/b" };',
      'export const model = defineModel({ type: "@a/b" });',
      'export const model = defineModel<Foo<{ type: "x/y" }>, B>({ type: "@a/b" });',
      'export const model = { ...base, type: "@a/b" };',
      'export const model = { type: "@a/b" } satisfies Model;',
    ]
  ) {
    assertEquals(readSource(source), {
      exports: "model",
      type: "@a/b",
      constant: false,
    }, source);
  }
  for (
    const source of [
      'const T = "@a/b";\nexport const model = { type: T };',
      'export const T: string = "@a/b"\nexport const model = { type: T as string };',
      'const T = "@a/b" as const;\nexport const model = { type: T };',
      'const type = "@a/b";\nexport const model = { type, x: 1 };',
      'export const model = { type: T };\nconst T = "@a/b";',
      '// const T = "@a/c";\nfunction f() { const T = "@a/d"; }\nconst T = "@a/b";\nexport const model = { type: T };',
    ]
  ) {
    assertEquals(readSource(source), {
      exports: "model",
      type: "@a/b",
      constant: true,
    }, source);
  }
});

Deno.test("D2: anything else is no type, never another one", () => {
  for (
    const source of [
      'export const model = { relations: [{ type: "command/shell" }] };',
      'export const model = { ...base, x: { type: "command/shell" } };',
      'export const model = { type: "@a/" + "b" };',
      'const T = "@a/" + NAME;\nexport const model = { type: T };',
      "export const model = { type: `@a/${b}` };",
      "export const model = { type: names.b };",
      'export const model = Object.assign({ type: "command/shell" }, { type: "@a/b" });',
      'export const model = { type: "@a/b", ...base };',
      'export const model = make(() => ({ type: "@a/b" }));',
      'export const model = { type: "--repo-dir=/tmp/x" };',
      'const model = { type: "@a/b" };\nexport { model };',
      'export const model = make("x");\nconst other = { type: "@a/b" };',
      "",
    ]
  ) assertEquals(typeOf(source), null, source);
});

Deno.test("a file that only adds to another type is told from a model", () => {
  const adds = 'export const extension = { type: "@a/b", methods: [] };';
  assertEquals(readSource(adds).exports, "extension");
  assertEquals(
    readSource(`// not export const model = {}\n${adds}`).exports,
    "extension",
  );
  assertEquals(readSource('const x = "export const extension";').exports, null);
  // These may export a model of their own by another name.
  for (const more of ["export { model };", 'export * from "./x.ts";']) {
    assertEquals(readSource(`${adds}\n${more}`).exports, null, more);
  }
  assertEquals(
    readSource(`${adds}\nexport const model = { type: "@a/c" };`).exports,
    "model",
  );
});
