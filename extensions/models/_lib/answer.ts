/**
 * The answer in words.
 *
 * @module
 */
import type { Smoke } from "./smoke.ts";
import type { Trial } from "./trial.ts";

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

/** The whole answer to one trial. */
export function trialText(t: Trial): string {
  const failedSetup = t.setup.filter((s) => s.status === "failed").length;
  const failedRuns = t.runs.filter((r) => r.exitCode !== 0).length;
  const what = oneLine(
    `${t.extension || t.path} ${t.version}${
      t.commit ? ` at ${t.commit}` : " as it is on disk"
    }`,
  );
  const lines = [
    `${what}: ${t.runs.length - failedRuns} of ${t.runs.length} run${
      t.runs.length === 1 ? "" : "s"
    } passed${
      failedSetup
        ? `, ${failedSetup} setup step${failedSetup === 1 ? "" : "s"} failed`
        : ""
    }, in ${t.seconds.toFixed(1)} s.`,
  ];
  for (const s of t.setup) {
    const why = s.error === null ? "" : `: ${cut(oneLine(s.error))}`;
    lines.push(
      `${s.status === "passed" ? "passed" : "FAILED"}  ${s.kind} ${
        oneLine(s.name)
      }  ${s.seconds.toFixed(1)} s${why}`,
    );
  }
  for (const r of t.runs) {
    const which = r.input === null ? "" : ` (input ${r.input})`;
    const data = r.dataNames.length
      ? `; data: ${oneLine(r.dataNames.join(", "))}`
      : "";
    const why = r.error === null ? "" : `: ${cut(oneLine(r.error))}`;
    lines.push(
      `${
        r.exitCode === 0 && r.error === null ? "passed" : "FAILED"
      }  ${r.kind} ${oneLine(r.name)}${which}  exit ${r.exitCode ?? "none"}, ${
        r.seconds.toFixed(1)
      } s${data}${why}`,
    );
  }
  lines.push(
    t.source.unchanged === true
      ? "The source checkout is unchanged: same HEAD, git status and listed files."
      : t.source.unchanged === false
      ? `The source checkout CHANGED: ${
        cut(oneLine(t.source.changes.join("; ")))
      }`
      : `The source checkout could not be checked: ${
        cut(oneLine(t.source.changes.join("; ")))
      }`,
  );
  if (t.problems.length === 0) {
    lines.push("The temporary folder and its workspace entry were removed.");
  }
  for (const p of t.problems) {
    lines.push(`Not cleaned up: ${cut(oneLine(p))}`);
  }
  return lines.join("\n");
}
