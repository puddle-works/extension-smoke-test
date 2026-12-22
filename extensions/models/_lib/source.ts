/**
 * Reads what a model file exports, and its type, without running the file.
 * It only has to be right or say nothing: a type that can't be read becomes a
 * failed step, while a wrong one could hide a broken type.
 *
 * @module
 */

/** What a type may look like: parts joined by `/`, none starting with `-`. */
export const TYPE = /^@?[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)+$/;

/** What a model file's source says. */
export interface ModelSource {
  /** A type of its own, methods for another type, or neither. */
  exports: "model" | "extension" | null;
  /** Its own type, or null when the source doesn't say it plainly. */
  type: string | null;
  /** True when that type is a constant, which swamp knows only once loaded. */
  constant: boolean;
}

/** One piece of source: a word, one sign, or a text. */
interface Token {
  kind: "word" | "sign" | "text";
  /** The word, the sign, or what is between the quotes. */
  value: string;
  /** How many brackets it stands in. */
  depth: number;
}

/** Where the text that opens at `at` ends, past its closing quote. */
function textEnd(source: string, at: number): number {
  const quote = source[at];
  let i = at + 1;
  while (i < source.length && source[i] !== quote) {
    if (source[i] === "\\") i += 2;
    else if (quote === "`" && source.startsWith("${", i)) {
      // Code again, up to its own closing brace.
      i = scan(source, i + 2, true).end + 1;
    } else i++;
  }
  return i + 1;
}

const SPACE = /(?:\s+|\/\/.*|\/\*[^]*?\*\/)+/y;
const WORD = /[\p{L}\p{N}_$#]+/uy;
const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/\w*/y;

/**
 * The source from `from` in pieces, without its comments, and where it ended:
 * at the end, or at a brace that closes more than it opened if `inText`.
 */
function scan(
  source: string,
  from: number,
  inText: boolean,
): { found: Token[]; end: number } {
  const found: Token[] = [];
  const take = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return pattern.exec(source)?.[0] ?? "";
  };
  let depth = 0;
  let i = from;
  while (i < source.length) {
    const space = take(SPACE, i);
    if (space) {
      i += space.length;
      continue;
    }
    const c = source[i];
    if (`"'\``.includes(c)) {
      const end = textEnd(source, i);
      found.push({ kind: "text", value: source.slice(i + 1, end - 1), depth });
      i = end;
      continue;
    }
    const word = take(WORD, i);
    if (word) {
      found.push({ kind: "word", value: word, depth });
      i += word.length;
      continue;
    }
    const last = found.at(-1);
    // After a value a slash divides; anywhere else it opens a pattern.
    const divides = last !== undefined && last.value !== "return" &&
      (last.kind !== "sign" || ")]}".includes(last.value));
    const pattern = c === "/" && !divides ? take(REGEX, i) : "";
    if (pattern) {
      found.push({ kind: "sign", value: pattern, depth });
      i += pattern.length;
      continue;
    }
    if (inText && depth === 0 && c === "}") break;
    if (")]}".includes(c)) depth--;
    found.push({ kind: "sign", value: c, depth });
    if ("([{".includes(c)) depth++;
    i++;
  }
  return { found, end: i };
}

const is = (t: Token | undefined, value: string) =>
  t !== undefined && t.kind !== "text" && t.value === value;

/** Whether nothing more is done to the value that ends before this piece. */
const ends = (t: Token | undefined) =>
  t === undefined || t.kind === "word" ||
  (t.kind === "sign" && ",;})".includes(t.value));

/** Where the value of the constant declared at `at` starts, or -1. */
function valueOf(all: Token[], at: number): number {
  for (let i = at; i < all.length && !is(all[i], ";"); i++) {
    if (
      is(all[i], "=") && all[i].depth === all[at].depth &&
      !is(all[i + 1], ">")
    ) return i + 1;
  }
  return -1;
}

/** Reads what a model file exports, and its type. */
export function readSource(source: string): ModelSource {
  const all = scan(source, 0, false).found;
  /** Every constant of the file itself, and where its value starts. */
  const constants = new Map<string, number>();
  const exported = new Set<string>();
  all.forEach((t, i) => {
    if (t.depth !== 0 || !is(t, "const") || all[i + 1]?.kind !== "word") return;
    const name = all[i + 1].value;
    constants.set(name, valueOf(all, i + 1));
    if (is(all[i - 1], "export")) exported.add(name);
  });
  // `export { … }` or `export * …`: it may export a model by another name.
  const others = all.some((t, i) =>
    t.depth === 0 && is(t, "export") &&
    (is(all[i + 1], "{") || is(all[i + 1], "*"))
  );
  const name = ["model", "behavior"].find((n) => exported.has(n));
  if (name === undefined) {
    return {
      exports: exported.has("extension") && !others ? "extension" : null,
      type: null,
      constant: false,
    };
  }
  const none: ModelSource = { exports: "model", type: null, constant: false };

  // The object, straight away or as the first thing given to a function.
  let at = constants.get(name) ?? -1;
  if (at < 0) return none;
  while (all[at]?.kind === "word" || is(all[at], ".")) at++;
  if (is(all[at], "<")) {
    // The function's type arguments, up to the bracket that calls it.
    const { depth } = all[at];
    while (at < all.length && !(is(all[at], "(") && is(all[at - 1], ">"))) {
      if (all[at].depth < depth || is(all[at], ";")) return none;
      at++;
    }
  }
  if (is(all[at], "(")) at++;
  if (!is(all[at], "{")) return none;
  const inside = all[at].depth + 1;
  const close = all.findIndex((t, i) => i > at && t.depth < inside);
  // Given more than the object, a function could take the type from there.
  if (close < 0 || is(all[close + 1], ",")) return none;

  for (let i = at + 1; i < all.length && all[i].depth >= inside; i++) {
    const [before, key, next, value, after] = all.slice(i - 1, i + 4);
    if (
      key.depth !== inside || key.kind === "sign" || key.value !== "type" ||
      !(i === at + 1 || is(before, ","))
    ) continue;
    // A later `...other` could give another type.
    if (
      all.slice(i, close).some((t, j, rest) =>
        t.depth === inside && is(t, ".") && is(rest[j + 1], ".")
      )
    ) return none;
    if (is(next, ":") && value?.kind === "text") {
      return ends(after) && TYPE.test(value.value)
        ? { ...none, type: value.value }
        : none;
    }
    const constant = is(next, ":")
      ? (value?.kind === "word" && ends(after) ? value.value : "")
      : (ends(next) ? "type" : "");
    const start = constants.get(constant) ?? -1;
    const text = all[start];
    return text?.kind === "text" && ends(all[start + 1]) &&
        TYPE.test(text.value)
      ? { ...none, type: text.value, constant: true }
      : none;
  }
  return none;
}
