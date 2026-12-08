/**
 * The Workflow gadget's expression language, in which a step's settings read earlier steps'
 * outputs: `{{ fetch_issue.title }}` inside a template, or a bare condition such as
 * `trigger.priority == "high" && length(trigger.labels) > 0`.
 *
 * Small and closed by design. An expression reads JSON values from its scope, combines them with a
 * few operators and calls the built-in functions below. It cannot define anything, reach a
 * prototype or a host function (only own properties are read), or run without bound: its length
 * and nesting are capped, parsing is linear, and every text it builds is capped. Text is parsed to
 * a tree first (`parse`) and evaluated after (`evaluateNode`), so a setting can be checked without
 * a scope.
 *
 * Templates have no escape for a literal `{{`: write `{{ "{{" }}`.
 */
import type { JsonValue } from "./protocol.ts";

/** The names an expression can read: each maps to a JSON value. */
export type Scope = Record<string, JsonValue>;

/** Thrown for a syntax or evaluation problem, with a message a person can act on. */
export class ExprError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExprError";
  }
}

const MAX_EXPRESSION_LENGTH = 2_000;
const MAX_DEPTH = 64;
const MAX_TEXT_LENGTH = 1_000_000;

type JsonObject = { [key: string]: JsonValue };

/* ── Values ─────────────────────────────────────────────────────────────── */

function isObject(value: JsonValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JavaScript truthiness over JSON: `false`, `null`, `0` and `""` are false; everything else, `[]` and `{}` included, is true. */
function isTruthy(value: JsonValue): boolean {
  return !(value === false || value === null || value === 0 || value === "");
}

/** Structural equality with no coercion: `1` is not `"1"`, `[1, 2]` is `[1, 2]`. */
function deepEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, index) => deepEqual(item, b[index] ?? null));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length
      && keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key] ?? null, b[key] ?? null));
  }
  return false;
}

/** A value as a template writes it: text as is, `null` as nothing, a list or object as compact JSON. */
function toText(value: JsonValue): string {
  if (value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** A value as an error message names it: `the text "abc"`, `the number 3`, `a list of 2 items`. */
function describe(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string") {
    const preview = value.length > 40 ? `${value.slice(0, 40)}…` : value;
    return `the text ${JSON.stringify(preview)}`;
  }
  if (typeof value === "number") return `the number ${value}`;
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `a list of ${value.length} item${value.length === 1 ? "" : "s"}`;
  return "an object";
}

/**
 * `value[key]`, as lenient as optional chaining and reading own properties only: anything absent
 * (a key of `null`, a missing key, an index out of range, a property of a text or number) is `null`.
 * A negative index counts from the end of a list or text.
 */
function member(value: JsonValue, key: JsonValue): JsonValue {
  if (Array.isArray(value) || typeof value === "string") {
    if (typeof key !== "number" || !Number.isInteger(key)) return null;
    const index = key < 0 ? value.length + key : key;
    return index >= 0 && index < value.length ? value[index] ?? null : null;
  }
  if (isObject(value)) {
    const name = typeof key === "number" ? String(key) : key;
    if (typeof name !== "string" || !Object.hasOwn(value, name)) return null;
    return value[name] ?? null;
  }
  return null;
}

/* ── Built-in functions ─────────────────────────────────────────────────── */

// A built-in's `run` throws an ExprError whose message continues the function's name
// ("needs text as its first argument, …"); the evaluator puts the name and the position in front.

interface BuiltIn {
  name: string;
  /** As the editor shows it: `slice(value, start, end?)`; `end?` is optional and `numbers…` is one or more. */
  signature: string;
  description: string;
  minArgs: number;
  maxArgs: number;
  run: (args: JsonValue[]) => JsonValue;
}

const ORDINALS = ["first", "second", "third"];

function wrongArgument(index: number, expected: string, got: JsonValue | undefined): ExprError {
  const ordinal = ORDINALS[index] ?? `number ${index + 1}`;
  return new ExprError(`needs ${expected} as its ${ordinal} argument, but got ${describe(got ?? null)}`);
}

function textArgument(args: JsonValue[], index: number): string {
  const value = args[index];
  if (typeof value !== "string") throw wrongArgument(index, "text", value);
  return value;
}

function listArgument(args: JsonValue[], index: number): JsonValue[] {
  const value = args[index];
  if (!Array.isArray(value)) throw wrongArgument(index, "a list", value);
  return value;
}

function objectArgument(args: JsonValue[], index: number): JsonObject {
  const value = args[index] ?? null;
  if (!isObject(value)) throw wrongArgument(index, "an object", value);
  return value;
}

function wholeNumberArgument(args: JsonValue[], index: number): number {
  const value = args[index];
  if (typeof value !== "number" || !Number.isInteger(value)) throw wrongArgument(index, "a whole number", value);
  return value;
}

const TOO_LONG = "would make a text longer than 1,000,000 characters";

/** `text`, unless it is longer than any text an expression may build. */
function capped(text: string): string {
  if (text.length > MAX_TEXT_LENGTH) throw new ExprError(TOO_LONG);
  return text;
}

/** The numbers `min` and `max` compare: their arguments, or the items of a single list. */
function numberArguments(args: JsonValue[]): number[] {
  const first = args[0];
  const items = args.length === 1 && Array.isArray(first) ? first : args;
  if (items.length === 0) throw new ExprError("needs at least one number");
  return items.map((item, index) => {
    if (typeof item !== "number") throw new ExprError(`needs numbers, but item ${index + 1} is ${describe(item)}`);
    return item;
  });
}

const NUMERIC_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

const BUILT_IN_DEFINITIONS: Omit<BuiltIn, "name" | "minArgs" | "maxArgs">[] = [
  {
    signature: "length(value)",
    description: "The number of characters in a text, items in a list or keys in an object; 0 for null.",
    run: ([value = null]) => {
      if (value === null) return 0;
      if (typeof value === "string" || Array.isArray(value)) return value.length;
      if (isObject(value)) return Object.keys(value).length;
      throw wrongArgument(0, "a text, list or object", value);
    },
  },
  {
    signature: "isEmpty(value)",
    description: "Whether the value is null, an empty text, an empty list or an empty object.",
    run: ([value = null]) =>
      value === null || value === "" || (Array.isArray(value) ? value.length === 0 : isObject(value) && Object.keys(value).length === 0),
  },
  {
    signature: "contains(value, part)",
    description: "Whether a text contains another text, a list contains an item, or an object has a key.",
    run: (args) => {
      const [value = null, part = null] = args;
      if (typeof value === "string") return value.includes(textArgument(args, 1));
      if (Array.isArray(value)) return value.some((item) => deepEqual(item, part));
      if (isObject(value)) return Object.hasOwn(value, textArgument(args, 1));
      throw wrongArgument(0, "a text, list or object", value);
    },
  },
  {
    signature: "startsWith(text, prefix)",
    description: "Whether the text begins with the prefix.",
    run: (args) => textArgument(args, 0).startsWith(textArgument(args, 1)),
  },
  {
    signature: "endsWith(text, suffix)",
    description: "Whether the text ends with the suffix.",
    run: (args) => textArgument(args, 0).endsWith(textArgument(args, 1)),
  },
  {
    signature: "lower(text)",
    description: "The text in lowercase.",
    run: (args) => textArgument(args, 0).toLowerCase(),
  },
  {
    signature: "upper(text)",
    description: "The text in uppercase.",
    run: (args) => textArgument(args, 0).toUpperCase(),
  },
  {
    signature: "trim(text)",
    description: "The text without spaces and line breaks at either end.",
    run: (args) => textArgument(args, 0).trim(),
  },
  {
    signature: "replace(text, find, with)",
    description: "The text with every occurrence of `find` replaced by `with`, taken literally.",
    run: (args) => {
      const text = textArgument(args, 0), find = textArgument(args, 1), replacement = textArgument(args, 2);
      if (find === "") throw new ExprError("needs some text to find");
      const pieces = text.split(find);
      if (text.length + (pieces.length - 1) * (replacement.length - find.length) > MAX_TEXT_LENGTH) throw new ExprError(TOO_LONG);
      return pieces.join(replacement);
    },
  },
  {
    signature: "split(text, separator)",
    description: "The list of pieces of the text between separators; an empty separator splits it into characters.",
    run: (args) => {
      const text = textArgument(args, 0), separator = textArgument(args, 1);
      return separator === "" ? Array.from(text) : text.split(separator);
    },
  },
  {
    signature: "join(list, separator)",
    description: "The list's items written as text, with the separator between them.",
    run: (args) => {
      const pieces = listArgument(args, 0).map(toText), separator = textArgument(args, 1);
      const length = pieces.reduce((total, piece) => total + piece.length, separator.length * Math.max(0, pieces.length - 1));
      if (length > MAX_TEXT_LENGTH) throw new ExprError(TOO_LONG);
      return pieces.join(separator);
    },
  },
  {
    signature: "slice(value, start, end?)",
    description: "Part of a text or list, from `start` up to (not including) `end`; negative positions count from the end.",
    run: (args) => {
      const [value = null] = args;
      const start = wholeNumberArgument(args, 1), end = args.length > 2 ? wholeNumberArgument(args, 2) : undefined;
      if (typeof value === "string" || Array.isArray(value)) return value.slice(start, end);
      throw wrongArgument(0, "a text or list", value);
    },
  },
  {
    signature: "first(list)",
    description: "The list's first item, or null when it is empty.",
    run: (args) => listArgument(args, 0)[0] ?? null,
  },
  {
    signature: "last(list)",
    description: "The list's last item, or null when it is empty.",
    run: (args) => listArgument(args, 0).at(-1) ?? null,
  },
  {
    signature: "keys(object)",
    description: "The list of the object's keys.",
    run: (args) => Object.keys(objectArgument(args, 0)),
  },
  {
    signature: "values(object)",
    description: "The list of the object's values.",
    run: (args) => Object.values(objectArgument(args, 0)),
  },
  {
    signature: "pluck(list, key)",
    description: "The list of each item's `key`, with null where an item has none.",
    run: (args) => {
      const list = listArgument(args, 0), key = args[1] ?? null;
      if (typeof key !== "string" && typeof key !== "number") throw wrongArgument(1, "a text or number", key);
      return list.map((item) => member(item, key));
    },
  },
  {
    signature: "get(value, path, fallback?)",
    description: "The value at a path such as \"a.b.0.c\", or the fallback (else null) when nothing is there.",
    run: (args) => {
      const [value = null, path = null, fallback = null] = args;
      if (typeof path !== "string" && typeof path !== "number") throw wrongArgument(1, "a path such as \"a.b.0\"", path);
      const segments = typeof path === "number" ? [path] : path === "" ? [] : path.split(".");
      let current = value;
      for (const segment of segments) {
        const indexed = typeof segment === "string" && /^-?\d+$/.test(segment) && (Array.isArray(current) || typeof current === "string");
        current = member(current, indexed ? Number(segment) : segment);
      }
      return current ?? fallback;
    },
  },
  {
    signature: "default(value, fallback)",
    description: "The value, or the fallback when the value is null or an empty text.",
    run: ([value = null, fallback = null]) => (value === null || value === "" ? fallback : value),
  },
  {
    signature: "not(value)",
    description: "true when the value is false, null, 0 or an empty text; otherwise false.",
    run: ([value = null]) => !isTruthy(value),
  },
  {
    signature: "string(value)",
    description: "The value as a template writes it: null as nothing, a list or object as JSON.",
    run: ([value = null]) => capped(toText(value)),
  },
  {
    signature: "number(value)",
    description: "The value as a number: a number as is, or a text that holds one, such as \"42\".",
    run: ([value = null]) => {
      if (typeof value === "number") return value;
      const text = typeof value === "string" ? value.trim() : "";
      const number = Number(text);
      if (NUMERIC_TEXT.test(text) && Number.isFinite(number)) return number;
      throw wrongArgument(0, "a number or a text that holds one", value);
    },
  },
  {
    signature: "json(value)",
    description: "The value written as indented JSON text.",
    run: ([value = null]) => capped(JSON.stringify(value, null, 2)),
  },
  {
    signature: "parseJson(text)",
    description: "The value a JSON text describes.",
    run: (args) => {
      const text = textArgument(args, 0);
      try {
        return JSON.parse(text) as JsonValue;
      } catch (error) {
        throw new ExprError(`could not read the text as JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  },
  {
    signature: "min(numbers…)",
    description: "The smallest of the numbers given, or of the numbers in one list.",
    run: (args) => numberArguments(args).reduce((least, number) => Math.min(least, number)),
  },
  {
    signature: "max(numbers…)",
    description: "The largest of the numbers given, or of the numbers in one list.",
    run: (args) => numberArguments(args).reduce((most, number) => Math.max(most, number)),
  },
  {
    signature: "round(number, digits?)",
    description: "The number rounded to a whole number, or to that many digits after the decimal point (up to 15).",
    run: (args) => {
      const number = args[0] ?? null;
      if (typeof number !== "number") throw wrongArgument(0, "a number", number);
      const digits = args.length > 1 ? wholeNumberArgument(args, 1) : 0;
      if (digits < 0 || digits > 15) throw new ExprError(`needs from 0 to 15 digits, but got ${digits}`);
      const scaled = Math.abs(number) * 10 ** digits;
      if (!Number.isFinite(scaled)) return number;
      return (Math.sign(number) * Math.round(scaled)) / 10 ** digits;
    },
  },
  {
    signature: "now()",
    description: "The current time, as an ISO text such as \"2026-03-01T09:30:00.000Z\".",
    run: () => new Date().toISOString(),
  },
  {
    signature: "if(condition, then, else)",
    description: "`then` when the condition is true, otherwise `else`; only the one chosen is worked out.",
    run: ([condition = null, whenTrue = null, whenFalse = null]) => (isTruthy(condition) ? whenTrue : whenFalse),
  },
];

/** A built-in's name and the numbers of arguments it takes, read from its signature. */
function withArity(definition: Omit<BuiltIn, "name" | "minArgs" | "maxArgs">): BuiltIn {
  const open = definition.signature.indexOf("(");
  const params = definition.signature.slice(open + 1, -1).split(", ").filter(Boolean);
  return {
    ...definition,
    name: definition.signature.slice(0, open),
    minArgs: params.filter((param) => !param.endsWith("?")).length,
    maxArgs: params.some((param) => param.endsWith("…")) ? Infinity : params.length,
  };
}

const BUILT_INS = BUILT_IN_DEFINITIONS.map(withArity);
const BUILT_INS_BY_NAME = new Map(BUILT_INS.map((builtIn) => [builtIn.name, builtIn]));

/** The built-in functions, for the editor's help: name, signature such as "contains(value, part)", one-line description. */
export const FUNCTIONS: { name: string; signature: string; description: string }[] = BUILT_INS.map(
  ({ name, signature, description }) => ({ name, signature, description }),
);

/* ── Tokens ─────────────────────────────────────────────────────────────── */

interface Token {
  kind: "number" | "text" | "keyword" | "name" | "operator" | "end";
  /** The token as written; a text token's `value` is the text it spells. */
  source: string;
  value: JsonValue;
  /** Offsets in the expression, `end` exclusive. */
  start: number;
  end: number;
}

// Longest first, so "<=" is read before "<".
const OPERATORS = ["??", "||", "&&", "==", "!=", "<=", ">=", "<", ">", "+", "-", "*", "/", "%", "!", "?", ":", ".", ",", "(", ")", "[", "]"];
const MISTAKES: [written: string, meant: string][] = [["===", "=="], ["!==", "!="], ["=", "=="], ["&", "&&"], ["|", "||"]];
const KEYWORDS = new Map<string, JsonValue>([["true", true], ["false", false], ["null", null]]);
const ESCAPES = new Map([["n", "\n"], ["t", "\t"], ["\\", "\\"], ['"', '"'], ["'", "'"]]);

const isDigit = (char: string | undefined) => char !== undefined && char >= "0" && char <= "9";
const isNameStart = (char: string | undefined) => char !== undefined && /[A-Za-z_]/.test(char);
const isNamePart = (char: string | undefined) => char !== undefined && /[A-Za-z0-9_]/.test(char);

/** `source`'s tokens, ending with an `end` token. `offset` is where `source` sits in the text a person sees, for positions in messages. */
function tokenize(source: string, offset: number): Token[] {
  const tokens: Token[] = [];
  const at = (index: number) => `(at character ${offset + index + 1})`;
  let index = 0;
  while (index < source.length) {
    const start = index;
    const char = source[index] ?? "";
    if (/\s/.test(char)) {
      index++;
    } else if (isDigit(char)) {
      while (isDigit(source[index])) index++;
      if (source[index] === "." && isDigit(source[index + 1])) {
        index++;
        while (isDigit(source[index])) index++;
      }
      const written = source.slice(start, index);
      const value = Number(written);
      if (!Number.isFinite(value)) throw new ExprError(`The number ${written.slice(0, 20)}… is too large ${at(start)}`);
      tokens.push({ kind: "number", source: written, value, start, end: index });
    } else if (isNameStart(char)) {
      while (isNamePart(source[index])) index++;
      const written = source.slice(start, index);
      const keyword = KEYWORDS.get(written);
      tokens.push({ kind: keyword === undefined ? "name" : "keyword", source: written, value: keyword === undefined ? written : keyword, start, end: index });
    } else if (char === '"' || char === "'") {
      let text = "";
      index++;
      while (source[index] !== char) {
        if (index >= source.length) throw new ExprError(`The text that starts ${at(start)} has no closing ${char}`);
        if (source[index] === "\\") {
          const escaped = ESCAPES.get(source[index + 1] ?? "");
          if (escaped === undefined) {
            throw new ExprError(`Unknown escape "\\${source[index + 1] ?? ""}" in a text ${at(index)}; use \\n, \\t, \\\\, \\" or \\'`);
          }
          text += escaped;
          index += 2;
        } else {
          text += source[index];
          index++;
        }
      }
      index++;
      tokens.push({ kind: "text", source: source.slice(start, index), value: text, start, end: index });
    } else {
      const operator = OPERATORS.find((candidate) => source.startsWith(candidate, index));
      const mistake = MISTAKES.find(([written]) => source.startsWith(written, index));
      if (mistake && !(operator && operator.length >= mistake[0].length)) {
        throw new ExprError(`Write "${mistake[1]}" instead of "${mistake[0]}" ${at(index)}`);
      }
      if (!operator) throw new ExprError(`Unexpected character "${char}" ${at(index)}`);
      index += operator.length;
      tokens.push({ kind: "operator", source: operator, value: operator, start, end: index });
    }
  }
  tokens.push({ kind: "end", source: "", value: null, start: source.length, end: source.length });
  return tokens;
}

/* ── Parsing ────────────────────────────────────────────────────────────── */

type BinaryOperator = "??" | "||" | "&&" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "+" | "-" | "*" | "/" | "%";

/** A parsed expression. `at` is a 1-based character position, for messages. */
type AstNode =
  | { type: "literal"; value: JsonValue }
  | { type: "list"; items: AstNode[]; at: number }
  | { type: "name"; name: string; at: number }
  | { type: "member"; object: AstNode; key: AstNode }
  | { type: "call"; builtIn: BuiltIn; args: AstNode[]; at: number }
  | { type: "unary"; operator: "!" | "-"; operand: AstNode; at: number }
  | { type: "binary"; operator: BinaryOperator; left: AstNode; right: AstNode; at: number }
  | { type: "conditional"; test: AstNode; whenTrue: AstNode; whenFalse: AstNode };

/** Each binary operator's precedence, lowest first; `?:` sits below them all. */
const PRECEDENCE = new Map<string, number>([
  ["??", 0], ["||", 1], ["&&", 2],
  ["==", 3], ["!=", 3],
  ["<", 4], ["<=", 4], [">", 4], [">=", 4],
  ["+", 5], ["-", 5],
  ["*", 6], ["/", 6], ["%", 6],
]);
const TIGHTEST = 6;

/** A recursive-descent parser over one expression's tokens. */
class Parser {
  private readonly tokens: Token[];
  private readonly offset: number;
  private index = 0;
  private depth = 0;

  constructor(tokens: Token[], offset: number) {
    this.tokens = tokens;
    this.offset = offset;
  }

  parseAll(): AstNode {
    const node = this.conditional();
    const rest = this.peek();
    if (rest.kind !== "end") this.fail(`Unexpected ${this.describeToken(rest)} after a complete expression`, rest);
    return node;
  }

  private peek(): Token {
    return this.tokens[this.index] ?? this.tokens[this.tokens.length - 1]!;
  }

  private take(): Token {
    const token = this.peek();
    if (token.kind !== "end") this.index++;
    return token;
  }

  private isOperator(operator: string): boolean {
    const token = this.peek();
    return token.kind === "operator" && token.source === operator;
  }

  private position(token: Token): number {
    return this.offset + token.start + 1;
  }

  private describeToken(token: Token): string {
    return token.kind === "end" ? "the end of the expression" : `"${token.source}"`;
  }

  private fail(message: string, token: Token): never {
    throw new ExprError(`${message} (at character ${this.position(token)})`);
  }

  private expect(operator: string, context: string): void {
    if (!this.isOperator(operator)) {
      this.fail(`Expected "${operator}" ${context}, but found ${this.describeToken(this.peek())}`, this.peek());
    }
    this.take();
  }

  /** Parses one level deeper, refusing to go past the nesting limit. */
  private nested<T>(parse: () => T): T {
    if (++this.depth > MAX_DEPTH) this.fail(`The expression is nested more than ${MAX_DEPTH} levels deep`, this.peek());
    const result = parse();
    this.depth--;
    return result;
  }

  private conditional(): AstNode {
    const test = this.binary(0);
    if (!this.isOperator("?")) return test;
    const question = this.take();
    const whenTrue = this.nested(() => this.conditional());
    this.expect(":", `to go with the "?" at character ${this.position(question)}`);
    const whenFalse = this.nested(() => this.conditional());
    return { type: "conditional", test, whenTrue, whenFalse };
  }

  private binary(level: number): AstNode {
    if (level > TIGHTEST) return this.unary();
    let left = this.binary(level + 1);
    for (let token = this.peek(); token.kind === "operator" && PRECEDENCE.get(token.source) === level; token = this.peek()) {
      this.take();
      const right = this.binary(level + 1);
      left = { type: "binary", operator: token.source as BinaryOperator, left, right, at: this.position(token) };
    }
    return left;
  }

  private unary(): AstNode {
    const token = this.peek();
    if (token.kind === "operator" && (token.source === "!" || token.source === "-")) {
      this.take();
      const operand = this.nested(() => this.unary());
      return { type: "unary", operator: token.source, operand, at: this.position(token) };
    }
    return this.postfix();
  }

  private postfix(): AstNode {
    let node = this.primary();
    for (;;) {
      const token = this.peek();
      if (this.isOperator(".")) {
        this.take();
        const name = this.take();
        if (name.kind !== "name" && name.kind !== "keyword") this.fail(`Expected a name after "."`, name);
        node = { type: "member", object: node, key: { type: "literal", value: name.source } };
      } else if (this.isOperator("[")) {
        this.take();
        const key = this.nested(() => this.conditional());
        this.expect("]", `to close the "[" at character ${this.position(token)}`);
        node = { type: "member", object: node, key };
      } else if (this.isOperator("(")) {
        this.fail(`Only the built-in functions can be called, by name, as in length(x)`, token);
      } else {
        return node;
      }
    }
  }

  private primary(): AstNode {
    const token = this.take();
    if (token.kind === "number" || token.kind === "text" || token.kind === "keyword") return { type: "literal", value: token.value };
    if (token.kind === "name") {
      if (this.isOperator("(")) return this.call(token);
      return { type: "name", name: token.source, at: this.position(token) };
    }
    if (token.kind === "operator" && token.source === "(") {
      const inner = this.nested(() => this.conditional());
      this.expect(")", `to close the "(" at character ${this.position(token)}`);
      return inner;
    }
    if (token.kind === "operator" && token.source === "[") return this.list(token);
    this.fail(token.kind === "end" ? "The expression ends where a value was expected" : `Expected a value but found "${token.source}"`, token);
  }

  /** A list literal, `[a, b]` or `[]`, its `[` already taken. */
  private list(open: Token): AstNode {
    const items: AstNode[] = [];
    if (!this.isOperator("]")) {
      for (;;) {
        items.push(this.nested(() => this.conditional()));
        if (!this.isOperator(",")) break;
        this.take();
      }
    }
    this.expect("]", `to close the list that starts at character ${this.position(open)}`);
    return { type: "list", items, at: this.position(open) };
  }

  private call(nameToken: Token): AstNode {
    const builtIn = BUILT_INS_BY_NAME.get(nameToken.source);
    if (!builtIn) {
      this.fail(`There is no function named "${nameToken.source}". The functions are: ${BUILT_INS.map((b) => b.name).join(", ")}`, nameToken);
    }
    this.take();
    const args: AstNode[] = [];
    if (!this.isOperator(")")) {
      for (;;) {
        args.push(this.nested(() => this.conditional()));
        if (!this.isOperator(",")) break;
        this.take();
      }
    }
    this.expect(")", `after the arguments of ${builtIn.name}`);
    if (args.length < builtIn.minArgs || args.length > builtIn.maxArgs) {
      const { minArgs, maxArgs } = builtIn;
      const takes = minArgs === maxArgs ? `${minArgs}` : maxArgs === Infinity ? `at least ${minArgs}` : `${minArgs} or ${maxArgs}`;
      this.fail(`${builtIn.name} takes ${takes} argument${maxArgs === 1 ? "" : "s"}, but was given ${args.length}: write ${builtIn.signature}`, nameToken);
    }
    return { type: "call", builtIn, args, at: this.position(nameToken) };
  }
}

/** `source` parsed to a tree. `offset` is where `source` sits in the text a person sees, for positions in messages. */
function parse(source: string, offset = 0): AstNode {
  if (source.length > MAX_EXPRESSION_LENGTH) {
    throw new ExprError(`The expression is ${source.length} characters long; the limit is 2,000`);
  }
  const tokens = tokenize(source, offset);
  if (tokens.length === 1) throw new ExprError(`The expression is empty (at character ${offset + 1})`);
  return new Parser(tokens, offset).parseAll();
}

/* ── Evaluation ─────────────────────────────────────────────────────────── */

function failAt(at: number, message: string): never {
  throw new ExprError(`${message} (at character ${at})`);
}

function evaluateNode(node: AstNode, scope: Scope): JsonValue {
  switch (node.type) {
    case "literal":
      return node.value;
    case "list": {
      // Its items are taken as they are, not copied, so the same large value may be listed many
      // times over: the list is measured, and may be as long as one text may.
      const items = node.items.map((item) => evaluateNode(item, scope));
      try {
        spend(items, { left: MAX_TEXT_LENGTH });
      } catch {
        failAt(node.at, "The list would be longer than 1,000,000 characters as JSON");
      }
      return items;
    }
    case "name":
      return lookUp(node.name, node.at, scope);
    case "member":
      return member(evaluateNode(node.object, scope), evaluateNode(node.key, scope));
    case "conditional":
      return evaluateNode(isTruthy(evaluateNode(node.test, scope)) ? node.whenTrue : node.whenFalse, scope);
    case "unary": {
      const operand = evaluateNode(node.operand, scope);
      if (node.operator === "!") return !isTruthy(operand);
      if (typeof operand !== "number") failAt(node.at, `"-" needs a number, but got ${describe(operand)}`);
      return -operand;
    }
    case "binary":
      return evaluateBinary(node, scope);
    case "call":
      return evaluateCall(node, scope);
  }
}

function lookUp(name: string, at: number, scope: Scope): JsonValue {
  if (Object.hasOwn(scope, name)) return scope[name] ?? null;
  const known = Object.keys(scope);
  const listed = known.length === 0
    ? "Nothing can be read here"
    : `The names you can use are: ${known.slice(0, 30).join(", ")}${known.length > 30 ? ", …" : ""}`;
  failAt(at, `There is no step or value named "${name}". ${listed}`);
}

function evaluateBinary(node: Extract<AstNode, { type: "binary" }>, scope: Scope): JsonValue {
  const { operator, at } = node;
  const left = evaluateNode(node.left, scope);
  if (operator === "&&") return isTruthy(left) ? evaluateNode(node.right, scope) : left;
  if (operator === "||") return isTruthy(left) ? left : evaluateNode(node.right, scope);
  if (operator === "??") return left !== null ? left : evaluateNode(node.right, scope);
  const right = evaluateNode(node.right, scope);
  switch (operator) {
    case "==":
      return deepEqual(left, right);
    case "!=":
      return !deepEqual(left, right);
    case "<": case "<=": case ">": case ">=": {
      let order: number;
      if (typeof left === "number" && typeof right === "number") order = left - right;
      else if (typeof left === "string" && typeof right === "string") order = left < right ? -1 : left > right ? 1 : 0;
      else failAt(at, `"${operator}" compares two numbers or two texts, but got ${describe(left)} and ${describe(right)}`);
      return operator === "<" ? order < 0 : operator === "<=" ? order <= 0 : operator === ">" ? order > 0 : order >= 0;
    }
    case "+":
      if (typeof left === "number" && typeof right === "number") return finite(left + right, operator, at);
      if (typeof left === "string" || typeof right === "string") {
        const joined = toText(left) + toText(right);
        if (joined.length > MAX_TEXT_LENGTH) failAt(at, `"+" ${TOO_LONG}`);
        return joined;
      }
      return failAt(at, `"+" adds two numbers or joins texts, but got ${describe(left)} and ${describe(right)}`);
    default: {
      if (typeof left !== "number" || typeof right !== "number") {
        failAt(at, `"${operator}" needs two numbers, but got ${describe(left)} and ${describe(right)}`);
      }
      if ((operator === "/" || operator === "%") && right === 0) failAt(at, "Cannot divide by zero");
      const result = operator === "-" ? left - right : operator === "*" ? left * right : operator === "/" ? left / right : left % right;
      return finite(result, operator, at);
    }
  }
}

function finite(result: number, operator: string, at: number): number {
  if (!Number.isFinite(result)) failAt(at, `The result of "${operator}" is too large`);
  return result;
}

function evaluateCall(node: Extract<AstNode, { type: "call" }>, scope: Scope): JsonValue {
  // `if` works out only the branch it picks, so the other may assume what the condition checked.
  if (node.builtIn.name === "if") {
    const [condition, whenTrue, whenFalse] = node.args as [AstNode, AstNode, AstNode];
    return evaluateNode(isTruthy(evaluateNode(condition, scope)) ? whenTrue : whenFalse, scope);
  }
  const args = node.args.map((arg) => evaluateNode(arg, scope));
  try {
    return node.builtIn.run(args);
  } catch (error) {
    if (error instanceof ExprError) failAt(node.at, `${node.builtIn.name} ${error.message}`);
    throw error;
  }
}

/** The value of `expression` read against `scope`. Throws an ExprError for a syntax or evaluation problem. */
export function evaluate(expression: string, scope: Scope): JsonValue {
  return evaluateNode(parse(expression), scope);
}

/** The message of whatever `check` throws, or null when it returns. */
function problemIn(check: () => unknown): string | null {
  try {
    check();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A syntax problem in `expression`, or null. Never throws. */
export function checkExpression(expression: string): string | null {
  return problemIn(() => parse(expression));
}

/* ── Templates ──────────────────────────────────────────────────────────── */

type Segment =
  | { kind: "text"; text: string }
  /** `source` is what sits between the braces; `start` is its offset in the template. */
  | { kind: "expression"; source: string; start: number };

/** Where the `}}` closing the `{{` at `open` ends: the first `}}` outside a string literal. -1 when none does. */
function templateEnd(text: string, open: number): number {
  let quote = "";
  for (let index = open + 2; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "}" && text[index + 1] === "}") {
      return index + 2;
    }
  }
  return -1;
}

/**
 * `text` cut into literal text and `{{ }}` expressions, which joined back (each expression inside
 * its braces) give `text` exactly. An unclosed `{{` and what follows it are kept as text, and
 * `unclosed` is its offset.
 */
function scanTemplate(text: string): { segments: Segment[]; unclosed: number | null } {
  const segments: Segment[] = [];
  let index = 0;
  for (let open = text.indexOf("{{"); open >= 0; open = text.indexOf("{{", index)) {
    const end = templateEnd(text, open);
    if (end < 0) {
      segments.push({ kind: "text", text: text.slice(index) });
      return { segments, unclosed: open };
    }
    if (open > index) segments.push({ kind: "text", text: text.slice(index, open) });
    segments.push({ kind: "expression", source: text.slice(open + 2, end - 2), start: open + 2 });
    index = end;
  }
  if (index < text.length) segments.push({ kind: "text", text: text.slice(index) });
  return { segments, unclosed: null };
}

function unclosedError(open: number): ExprError {
  return new ExprError(`The "{{" at character ${open + 1} has no closing "}}"`);
}

/** `text`'s segments, after checking that every `{{` is closed and every expression parses. */
function parseTemplate(text: string): (string | AstNode)[] {
  const { segments, unclosed } = scanTemplate(text);
  if (unclosed !== null) throw unclosedError(unclosed);
  return segments.map((segment) => (segment.kind === "text" ? segment.text : parse(segment.source, segment.start)));
}

/** `text` with every `{{ expression }}` replaced by its value. */
export function renderTemplate(text: string, scope: Scope): string {
  let output = "";
  for (const part of parseTemplate(text)) {
    output += typeof part === "string" ? part : toText(evaluateNode(part, scope));
    if (output.length > MAX_TEXT_LENGTH) throw new ExprError("The text would be longer than 1,000,000 characters");
  }
  return output;
}

/** A syntax problem in `text`'s templates (an unclosed `{{`, a bad expression), or null. Never throws. */
export function checkTemplate(text: string): string | null {
  return problemIn(() => parseTemplate(text));
}

/* ── JSON settings ──────────────────────────────────────────────────────── */

/**
 * Whether `text` is exactly one `{{ expression }}` and nothing else: a `json` setting's string that
 * is takes the expression's value, with its type (see `renderJson`). Never throws.
 */
export function isSoleExpression(text: string): boolean {
  return text.startsWith("{{") && templateEnd(text, 0) === text.length;
}

/** The expression when `text` is exactly one `{{ expression }}` and nothing else, or null. */
function soleExpression(text: string, offset: number): AstNode | null {
  if (!isSoleExpression(text)) return null;
  return parse(text.slice(2, -2), offset + 2);
}

function parseJsonText(text: string): JsonValue {
  try {
    return JSON.parse(text) as JsonValue;
  } catch (error) {
    throw new ExprError(`The JSON is not valid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `value` with `render` applied to each string value (not to object keys), naming the place of any problem. */
function mapStrings(value: JsonValue, path: string, depth: number, render: (text: string) => JsonValue): JsonValue {
  if (depth > MAX_DEPTH) throw new ExprError(`The JSON is nested more than ${MAX_DEPTH} levels deep`);
  if (typeof value === "string") {
    try {
      return render(value);
    } catch (error) {
      if (error instanceof ExprError && path) throw new ExprError(`In ${path}: ${error.message}`);
      throw error;
    }
  }
  if (Array.isArray(value)) return value.map((item, index) => mapStrings(item, `${path}[${index}]`, depth + 1, render));
  if (isObject(value)) {
    // fromEntries defines own properties, so a "__proto__" key stays a key.
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, path ? `${path}.${key}` : key, depth + 1, render)]),
    );
  }
  return value;
}

/**
 * Takes `value`'s length as JSON text from `budget`, and throws once nothing is left: before the
 * rest of the value is even looked at, so a value far over the budget costs no more to refuse
 * than one just over it.
 */
function spend(value: JsonValue, budget: { left: number }): void {
  if (Array.isArray(value)) {
    // The brackets, and a comma before every item but the first.
    budget.left -= 2;
    for (const [index, item] of value.entries()) {
      if (index) budget.left -= 1;
      spend(item ?? null, budget);
    }
  } else if (isObject(value)) {
    let first = true;
    budget.left -= 2;
    for (const key of Object.keys(value)) {
      budget.left -= JSON.stringify(key).length + (first ? 1 : 2);
      first = false;
      spend(value[key] ?? null, budget);
    }
  } else if (typeof value !== "string" || value.length + 2 <= budget.left) {
    // As JSON writes it: a number digit by digit, a string with its quotes and escapes.
    budget.left -= JSON.stringify(value ?? null).length;
  } else {
    budget.left = -1;
  }
  if (budget.left < 0) throw new ExprError("The value would be longer than 1,000,000 characters once its expressions are filled in");
}

/**
 * A `json` setting's value. Text that is exactly one `{{ expression }}` (around spaces aside) is
 * that expression's value, its type intact; otherwise the text is parsed as JSON and each string
 * value in it rendered: one that is exactly one `{{ expression }}` becomes the value, any other is
 * rendered as a template. Empty text is null. An expression's value is taken as it is, not copied,
 * so the same large value may be read many times over; what the expressions fill in is therefore
 * measured as it is filled in, and all of it together may be as long as one text may.
 */
export function renderJson(text: string, scope: Scope): JsonValue {
  const budget = { left: MAX_TEXT_LENGTH };
  const within = (value: JsonValue) => {
    spend(value, budget);
    return value;
  };
  const leading = text.length - text.trimStart().length;
  const sole = soleExpression(text.trim(), leading);
  if (sole) return within(evaluateNode(sole, scope));
  if (text.trim() === "") return null;
  return mapStrings(parseJsonText(text), "", 0, (string) => {
    const expression = soleExpression(string, 0);
    return within(expression ? evaluateNode(expression, scope) : renderTemplate(string, scope));
  });
}

/** A problem in a `json` setting's text, or null. With `templates` false the text must be plain JSON. Never throws. */
export function checkJson(text: string, templates = true): string | null {
  return problemIn(() => {
    if (text.trim() === "") return;
    if (!templates) {
      parseJsonText(text);
      return;
    }
    const leading = text.length - text.trimStart().length;
    if (soleExpression(text.trim(), leading)) return;
    mapStrings(parseJsonText(text), "", 0, (string) => {
      parseTemplate(string);
      return string;
    });
  });
}

/* ── Names ──────────────────────────────────────────────────────────────── */

/** The root name tokens of `source`: names read from the scope, not after a "." and not called. Throws if `source` cannot be tokenized. */
function rootNames(source: string): Token[] {
  const tokens = tokenize(source, 0);
  const isOperatorAt = (index: number, operator: string) => tokens[index]?.kind === "operator" && tokens[index]?.source === operator;
  return tokens.filter((token, index) => token.kind === "name" && !isOperatorAt(index - 1, ".") && !isOperatorAt(index + 1, "("));
}

/** The expressions `text` holds: all of it when `bare`, else what sits inside each closed `{{ }}`. */
function expressionsIn(text: string, bare: boolean): string[] {
  if (bare) return [text];
  return scanTemplate(text).segments.flatMap((segment) => (segment.kind === "expression" ? [segment.source] : []));
}

function renameInExpression(source: string, from: string, to: string): string {
  let names: Token[];
  try {
    names = rootNames(source);
  } catch {
    return source;
  }
  let renamed = "";
  let copied = 0;
  for (const token of names) {
    if (token.source !== from) continue;
    renamed += source.slice(copied, token.start) + to;
    copied = token.end;
  }
  return renamed + source.slice(copied);
}

/**
 * Renames the name `from` to `to` wherever `text` reads it: in the one expression `text` is when
 * `bare`, else in each `{{ }}`. Property names, string literals, function names and text outside
 * the braces stay byte for byte, as does an expression that cannot be tokenized.
 */
export function renameInTemplate(text: string, from: string, to: string, bare: boolean): string {
  if (bare) return renameInExpression(text, from, to);
  return scanTemplate(text).segments
    .map((segment) => (segment.kind === "text" ? segment.text : `{{${renameInExpression(segment.source, from, to)}}}`))
    .join("");
}

/**
 * `renameInTemplate` for a `json` setting. Running the setting parses its JSON before reading the
 * expressions in its strings, so `"{{ get(a, \"b\") }}"` holds the expression `get(a, "b")`: each
 * string value is decoded, renamed in, and written back only when that changed it, which leaves the
 * rest of the text laid out as it was. Text that is not JSON (one `{{ }}` for the whole setting, or
 * something not yet valid) is renamed in as a template.
 */
export function renameInJson(text: string, from: string, to: string): string {
  try {
    JSON.parse(text);
  } catch {
    return renameInTemplate(text, from, to, false);
  }
  // Every string is matched whole, keys too, so that no match starts inside one. In valid JSON a
  // string before a colon is a key, and a key is not a template.
  return text.replace(/"(?:[^"\\]|\\.)*"(\s*:)?/g, (token: string, colon?: string) => {
    if (colon !== undefined) return token;
    const value = JSON.parse(token) as string;
    const renamed = renameInTemplate(value, from, to, false);
    return renamed === value ? token : JSON.stringify(renamed);
  });
}

/** The texts a `json` setting's expressions sit in: its string values once decoded, or the text itself when it is not JSON. */
function decodedStrings(text: string): string[] {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(text) as JsonValue;
  } catch {
    return [text];
  }
  const strings: string[] = [];
  const collect = (value: JsonValue): void => {
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (isObject(value)) Object.values(value).forEach(collect);
  };
  collect(parsed);
  return strings;
}

/**
 * The names `text` reads from its scope, each once, in order of first use: `text` being one
 * expression when `bare`, a `json` setting when `json`, and a template otherwise. Never throws.
 */
export function referencedNames(text: string, bare: boolean, json = false): string[] {
  const names = new Set<string>();
  for (const part of json ? decodedStrings(text) : [text]) {
    for (const source of expressionsIn(part, bare)) {
      try {
        for (const token of rootNames(source)) names.add(token.source);
      } catch {
        // An expression that cannot be tokenized reads nothing known.
      }
    }
  }
  return [...names];
}
