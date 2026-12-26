/**
 * The one way extension-smoke-test runs a program: the swamp CLI, signed in by
 * the person running it. Tests pass a fake {@link Swamp} instead of
 * {@link makeRealSwamp}.
 *
 * @module
 */

/** What one swamp command gave back. */
export interface SwampResult {
  /** The exit code, or null if swamp could not start or was stopped. */
  code: number | null;
  /** Standard output. */
  stdout: string;
  /** Standard error, or why swamp could not start. */
  stderr: string;
  /** True when it was stopped at its time limit. */
  timedOut: boolean;
}

/** Runs `swamp ARGS --json` in the folder `cwd`, for `timeoutMs` at most. */
export type Swamp = (
  args: string[],
  options: { cwd: string; timeoutMs: number },
) => Promise<SwampResult>;

/** The `SWAMP_` variables passed on: the sign-in, and where swamp keeps its own files. */
const KEPT = new Set([
  "SWAMP_API_KEY",
  "SWAMP_API_KEY_FILE",
  "SWAMP_CLUB_URL",
  "SWAMP_CA_CERT",
  "SWAMP_HOME",
  "SWAMP_CONFIG_DIR",
]);

/**
 * The environment for swamp: everything but the other `SWAMP_` variables, so
 * none, such as `SWAMP_REPO_DIR` or `SWAMP_SERVE_URL`, sends a step to a real
 * repo or a server.
 */
export function swampEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !k.startsWith("SWAMP_") || KEPT.has(k)),
  );
}

/**
 * A {@link Swamp} that runs the real swamp from the PATH, with an argument
 * array and never a shell. It runs in a process group of its own, and when it
 * ends or its time is up the whole group is killed, so nothing in it lives on.
 */
export function makeRealSwamp(
  env: () => Record<string, string> = () => Deno.env.toObject(),
  kill: typeof Deno.kill = Deno.kill,
  program = "swamp",
): Swamp {
  return async (args, { cwd, timeoutMs }) => {
    let child: Deno.ChildProcess;
    try {
      // swamp-quality-ignore deno-command: running swamp in a throwaway repo is this extension's purpose; arguments are an array, never a shell
      child = new Deno.Command(program, {
        args: [...args, "--json", "--no-telemetry"],
        cwd,
        clearEnv: true,
        env: { ...swampEnv(env()), NO_COLOR: "1" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        detached: true,
      }).spawn();
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return {
        code: null,
        stdout: "",
        stderr: error instanceof Deno.errors.NotFound
          ? "swamp was not found on the PATH"
          : `swamp could not start: ${why}`,
        timedOut: false,
      };
    }
    const killGroup = () => {
      try {
        // Minus its id: the group, so swamp and everything it started.
        kill(-child.pid, "SIGKILL");
      } catch {
        // Nothing of it is left.
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sweep: ReturnType<typeof setInterval> | undefined;
    const late = new Promise<SwampResult>((resolve) => {
      timer = setTimeout(async () => {
        killGroup();
        await child.status;
        resolve({ code: null, stdout: "", stderr: "", timedOut: true });
      }, timeoutMs);
    });
    const done = Promise.all([
      child.status.then(({ code }) => {
        // What it left running could hold the output open. Again and again,
        // because a process being started just then can miss one kill.
        killGroup();
        sweep = setInterval(killGroup, 50);
        return code;
      }),
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).then(([code, stdout, stderr]) => ({
      code,
      stdout,
      stderr,
      timedOut: false,
    }));
    try {
      return await Promise.race([done, late]);
    } finally {
      clearTimeout(timer);
      clearInterval(sweep);
    }
  };
}
