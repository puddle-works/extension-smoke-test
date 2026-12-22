/**
 * The answer in words.
 *
 * @module
 */
import type { Smoke } from "./smoke.ts";

/** The most characters of one error the answer shows. */
export const MAX_ERROR = 300;

/** Text on one line, without control or bidirectional characters. */
export function oneLine(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .trim();
}

const cut = (text: string) =>
  text.length > MAX_ERROR ? `${text.slice(0, MAX_ERROR - 1)}…` : text;

/** The whole answer to one smoke run. */
export function answerText(found: Smoke): string {
  const { steps } = found;
  const failed = steps.filter((s) => s.status === "failed").length;
  const what = oneLine(`${found.extension} ${found.version}`);
  const from = found.path === null ? "" : ` from ${oneLine(found.path)}`;
  const went = failed === 0
    ? `all ${steps.length} steps passed`
    : `${failed} of ${steps.length} step${
      steps.length === 1 ? "" : "s"
    } failed`;
  const lines = [`${what}${from}: ${went} in ${found.seconds.toFixed(1)} s.`];
  for (const s of steps) {
    // The first line names what was pulled or linked.
    const did = s.kind === "pull" || s.kind === "link"
      ? s.kind
      : `${s.kind} ${oneLine(s.name)}`;
    const why = s.error === null ? "" : `: ${cut(oneLine(s.error))}`;
    lines.push(
      `${s.status === "passed" ? "passed" : "FAILED"}  ${did}  ${
        s.seconds.toFixed(1)
      } s${why}`,
    );
  }
  for (const n of found.notChecked) {
    lines.push(`Not checked: ${cut(oneLine(n))}.`);
  }
  if (found.smokeMethodsListed === 0) {
    lines.push("No smoke methods are listed for this extension.");
  }
  if (found.repoRemoved) lines.push("The throwaway repo was removed.");
  for (const p of found.problems) {
    lines.push(`Not cleaned up: ${cut(oneLine(p))}`);
  }
  return lines.join("\n");
}

/** What the phrase says about an extension it doesn't test. */
export function refusalText(extension: string): string {
  return `The phrase tests only @puddleworks and @swamp extensions, because testing one loads its code on this computer as you. To test ${extension}, run the @puddleworks/extension-smoke-test workflow.`;
}
