/**
 * Takes keys and tokens out of text that code under test printed, before any of
 * it is stored or answered: the values of the caller's own secret-named
 * variables, and text shaped like a common key or token.
 *
 * @module
 */

/** What a removed key or token is shown as. */
export const REDACTED = "[redacted]";

/** A variable name that says its value is a key, token or password. */
export const SECRET_NAME =
  /KEY|TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|AUTH(?!OR)|COOKIE|PRIVATE|SIGNIN/i;

/** Shorter values are too likely to be ordinary words to remove everywhere. */
const SHORTEST = 6;

/** Text shaped like a key or token, and what it becomes. */
const SHAPES: [RegExp, string][] = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[^]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    REDACTED,
  ],
  [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, REDACTED],
  [/\b(Bearer|Basic)(\s+)[\w.~+/=-]{8,}/gi, `$1$2${REDACTED}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${REDACTED}@`],
  [
    /\b(\w*(?:KEY|TOKEN|SECRET|PASSWORD)\w*)(["']?\s*[=:]\s*["']?)[^\s"',;]{6,}/gi,
    `$1$2${REDACTED}`,
  ],
  // Last, so the rules above still see a name before its value: a word that
  // names itself a token, secret, password or API key and carries a digit.
  [
    /\b(?=[\w-]*\d)[\w-]*(?:token|secret|passw|apikey|api_key)[\w-]*/gi,
    REDACTED,
  ],
];

/** The values of this environment's secret-named variables, longest first. */
export function secretValues(env: Record<string, string>): string[] {
  return [
    ...new Set(
      Object.entries(env)
        .filter(([k, v]) => SECRET_NAME.test(k) && v.length >= SHORTEST)
        .map(([, v]) => v),
    ),
  ].sort((a, b) => b.length - a.length);
}

/** Whether a value is one of these secrets or shaped like a key or token. */
export function looksSecret(value: string, secrets: string[]): boolean {
  return redact(value, secrets) !== value;
}

/** The text with every known secret and key-shaped piece replaced. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join(REDACTED);
  for (const [shape, by] of SHAPES) out = out.replace(shape, by);
  return out;
}

/** A copy of a value with every string in it, object keys included, redacted. */
export function redactAll<T>(value: T, secrets: string[]): T {
  if (typeof value === "string") return redact(value, secrets) as T;
  if (Array.isArray(value)) {
    return value.map((v) => redactAll(v, secrets)) as T;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map((
        [k, v],
      ) => [redact(k, secrets), redactAll(v, secrets)]),
    ) as T;
  }
  return value;
}
