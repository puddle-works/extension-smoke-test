/**
 * What extension-smoke-test reads: the extension's name, the list of methods
 * safe to run, and the types and workflows an extension's manifest lists.
 *
 * @module
 */
import { parse as parseYaml } from "jsr:@std/yaml@1.0.10";
import { z } from "npm:zod@4";

const NAME = /^@?[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const TYPE = /^@?[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)+$/;
const MODEL = /export\s+const\s+(?:model|behavior)\b/;

const SmokeList = z.array(z.strictObject({
  extension: z.string(),
  type: z.string().regex(TYPE),
  method: z.string().regex(/^[A-Za-z_]\w*$/),
  inputs: z.record(z.string(), z.unknown()).default({}),
}));

const Manifest = z.object({
  name: z.string(),
  version: z.coerce.string(),
  models: z.array(z.string()).nullish().transform((v) => v ?? []),
  workflows: z.array(z.string()).nullish().transform((v) => v ?? []),
});

/** The first of these folders in `root` that has `file`. Never leaves `root`. */
async function readFirst(root: string, file: string, folders: string[]) {
  if (file.startsWith("/") || file.split("/").includes("..")) return null;
  for (const folder of folders) {
    try {
      const source = await Deno.readTextFile(`${root}/${folder}${file}`);
      return { folder, source };
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return null;
}

/**
 * The type a model file gives: the first `type` in its model, as plain text or
 * as a constant that the same file sets to plain text. Null for anything else,
 * so that the file is reported and never taken for another type.
 */
function typeOf(source: string): { type: string; constant: boolean } | null {
  // Without the comments that start a line; others could be part of a text.
  const code = source.replace(/^[ \t]*(?:\/\/.*$|\/\*[^]*?\*\/)/gm, "");
  const at = code.search(MODEL);
  if (at < 0) return null;
  const first = code.slice(at).match(
    /\btype\s*(?::\s*(?:(["'`])([^"'`\n]*)\1|([A-Za-z_$][\w$]*)\s*[,}])|[:,}])/,
  );
  if (!first) return null;
  let type: string | undefined = first[2];
  const constant = type === undefined;
  if (constant) {
    // `type: NAME`, or `type` alone for a constant called type.
    const named = first[3] ?? (first[0].includes(":") ? null : "type");
    for (
      const [, name, , text] of code.matchAll(
        /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]*)?=\s*(["'`])([^"'`\n]*)\2/gm,
      )
    ) if (name === named) type = text;
  }
  return type !== undefined && TYPE.test(type) ? { type, constant } : null;
}

function workflowName(source: string): string | null {
  try {
    const name = (parseYaml(source) as { name?: unknown } | null)?.name;
    return typeof name === "string" && !name.startsWith("-") ? name : null;
  } catch {
    return null;
  }
}

/**
 * `owner/name` or `@owner/name`, in any letter case and with any further
 * `/parts`, as `@owner/name`. Refuses anything else, so it can't be read as an
 * option.
 */
export function extensionName(text: string): string {
  const name = text.trim().toLowerCase();
  if (!NAME.test(name)) {
    throw new Error(
      `"${text}" is not an extension name like puddleworks/harvester`,
    );
  }
  return name.startsWith("@") ? name : `@${name}`;
}

/** The version as given, or "" for the latest. Refuses what can't be one. */
export function extensionVersion(text: string): string {
  const version = text.trim();
  if (version && !VERSION.test(version)) {
    throw new Error(`"${text}" is not a version like 2026.12.18.5`);
  }
  return version;
}

/** One method that is safe to run. */
export interface SmokeMethod {
  /** The extension it belongs to, as `@owner/name`. */
  extension: string;
  /** The type that has it. */
  type: string;
  /** Its name. */
  method: string;
  /** What to pass it. */
  inputs: Record<string, unknown>;
}

/** Reads the `smokeMethods` setting. Refuses a list with anything wrong in it. */
export function parseSmokeMethods(text: string): SmokeMethod[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("smokeMethods is not JSON; use [] to run no method");
  }
  const list = SmokeList.safeParse(value);
  if (!list.success) {
    throw new Error(
      `smokeMethods is not a list of {extension, type, method, inputs}: ${
        list.error.issues.map((i) => `${i.path.join(".")} ${i.message}`.trim())
          .join("; ")
      }`,
    );
  }
  return list.data.map((entry) => {
    try {
      return { ...entry, extension: extensionName(entry.extension) };
    } catch (error) {
      throw new Error(`smokeMethods: ${(error as Error).message}`);
    }
  });
}

/** One file under `models:`. */
export interface ModelFile {
  /** As the manifest names it. */
  file: string;
  /** Its source, or null when it isn't there. */
  source: string | null;
  /** Its type, or null when the source doesn't say it plainly. */
  type: string | null;
  /** True when that type is a constant, which swamp knows only once loaded. */
  constant: boolean;
  /** True when it only adds methods to another type. */
  extendsOther: boolean;
}

/** One file under `workflows:`. */
export interface WorkflowFile {
  /** As the manifest names it. */
  file: string;
  /** Its source, or null when it isn't there. */
  source: string | null;
  /** The workflow's name, or null when it can't be read. */
  name: string | null;
  /** True when it is in a checkout's root `workflows/`, which swamp doesn't load. */
  atRoot: boolean;
}

/** What an extension's manifest says it has. */
export interface Contents {
  /** The extension's name. */
  name: string;
  /** Its version. */
  version: string;
  /** Its model files. */
  models: ModelFile[];
  /** Its workflow files. */
  workflows: WorkflowFile[];
}

/** Reads the manifest in `root`, a pulled copy or a checkout, and the files it lists. */
export async function readContents(root: string): Promise<Contents> {
  const manifest = Manifest.parse(
    parseYaml(await Deno.readTextFile(`${root}/manifest.yaml`)),
  );
  const models = manifest.models.map(async (file): Promise<ModelFile> => {
    const found = await readFirst(root, file, [
      "models/",
      "extensions/models/",
      "",
    ]);
    const source = found?.source ?? null;
    const own = source === null ? null : typeOf(source);
    return {
      file,
      source,
      type: own?.type ?? null,
      constant: own?.constant ?? false,
      extendsOther: source !== null && !MODEL.test(source) &&
        /export\s+const\s+extension\b/.test(source),
    };
  });
  const workflows = manifest.workflows.map(
    async (file): Promise<WorkflowFile> => {
      const found = await readFirst(root, file, [
        "workflows/",
        "extensions/workflows/",
        "",
      ]);
      return {
        file,
        source: found?.source ?? null,
        name: found ? workflowName(found.source) : null,
        atRoot: found?.folder === "workflows/",
      };
    },
  );
  return {
    name: manifest.name,
    version: manifest.version,
    models: await Promise.all(models),
    workflows: await Promise.all(workflows),
  };
}
