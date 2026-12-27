/**
 * What extension-smoke-test reads: the extension's name, the list of methods
 * safe to run, and the types and workflows an extension's manifest lists.
 *
 * @module
 */
import { parse as parseYaml } from "jsr:@std/yaml@1.0.10";
import { z } from "npm:zod@4";
import { type ModelSource, readSource, TYPE } from "./source.ts";

const NAME = /^@?[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;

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
  behaviors: z.array(z.string()).nullish().transform((v) => v ?? []),
  workflows: z.array(z.string()).nullish().transform((v) => v ?? []),
});

/** The most bytes of one manifest, model or workflow file that are read. */
export const MOST_FILE_BYTES = 4 * 1024 * 1024;

/** The most bytes of the manifest and the files it lists that are read, in all. */
export const MOST_TOTAL_BYTES = 16 * 1024 * 1024;

/**
 * At most `most` bytes of the regular file at `path`, checked on the file
 * opened, not on its name. A file that has more is refused as changed, so
 * a file swapped or grown after it was looked at is never read whole.
 * `name` is how errors name it.
 */
export async function readAtMost(
  path: string,
  name: string,
  most: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const file = await Deno.open(path);
  try {
    if (!(await file.stat()).isFile) {
      throw new Error(`${name} is not a regular file`);
    }
    // One byte more than it may have, to see if it has more.
    const buffer = new Uint8Array(most + 1);
    let got = 0;
    while (got < buffer.length) {
      const n = await file.read(buffer.subarray(got));
      if (n === null) break;
      got += n;
    }
    if (got > most) throw new Error(`${name} changed while it was read`);
    return buffer.subarray(0, got);
  } finally {
    file.close();
  }
}

/** What is left of {@link MOST_TOTAL_BYTES} for one manifest's reads. */
interface Budget {
  left: number;
}

/**
 * A regular file's text, at most {@link MOST_FILE_BYTES} of it, and within
 * what is left of the budget. Anything else, such as a pipe or a device, or
 * a link to one, is refused without being opened, unless it is swapped in
 * just as it is opened. `name` is how errors name it.
 */
async function readSmall(
  path: string,
  name: string,
  budget: Budget,
): Promise<string> {
  const info = await Deno.stat(path);
  if (!info.isFile) throw new Error(`${name} is not a regular file`);
  if (info.size > MOST_FILE_BYTES) {
    throw new Error(`${name} is larger than ${MOST_FILE_BYTES} bytes`);
  }
  // Taken before the read, so reads under way together stay within it.
  budget.left -= info.size;
  if (budget.left < 0) {
    throw new Error(
      `the manifest and the files it lists are more than ${MOST_TOTAL_BYTES} bytes in all`,
    );
  }
  return new TextDecoder().decode(await readAtMost(path, name, info.size));
}

/** The first of these folders in `root` that has `file`. Never leaves `root`. */
async function readFirst(
  root: string,
  file: string,
  folders: string[],
  budget: Budget,
) {
  if (file.startsWith("/") || file.split("/").includes("..")) return null;
  for (const folder of folders) {
    try {
      const source = await readSmall(
        `${root}/${folder}${file}`,
        `${folder}${file}`,
        budget,
      );
      return { folder, source };
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return null;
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

/** One file under `models:` or `behaviors:`. */
export interface ModelFile {
  /** As the manifest names it. */
  file: string;
  /** What its source says, or null when it isn't there. */
  source: ModelSource | null;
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
  const budget = { left: MOST_TOTAL_BYTES };
  const manifest = Manifest.parse(
    parseYaml(
      await readSmall(`${root}/manifest.yaml`, "manifest.yaml", budget),
    ),
  );
  // A file listed twice is read once.
  const once = (files: string[]) => [...new Set(files)];
  const read = (files: string[], folders: string[]) =>
    once(files).map(async (file): Promise<ModelFile> => {
      const found = await readFirst(root, file, folders, budget);
      return { file, source: found && readSource(found.source) };
    });
  // Two names for the same thing; a pulled copy has every file in models/.
  const models = [
    ...read(manifest.models, [
      "models/",
      "extensions/models/",
      "extensions/behaviors/",
      "",
    ]),
    ...read(manifest.behaviors, [
      "extensions/behaviors/",
      "extensions/models/",
      "models/",
      "",
    ]),
  ];
  const workflows = once(manifest.workflows).map(
    async (file): Promise<WorkflowFile> => {
      const found = await readFirst(
        root,
        file,
        ["workflows/", "extensions/workflows/", ""],
        budget,
      );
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
