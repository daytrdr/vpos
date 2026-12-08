// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  checkExpression,
  checkJson,
  checkTemplate,
  evaluate,
  ExprError,
  FUNCTIONS,
  referencedNames,
  renameInJson,
  renameInTemplate,
  renderJson,
  renderTemplate,
  type Scope,
} from "../files/lib/expr.ts";

// The Workflow gadget's expression and template language: what steps' settings read from earlier
// steps' outputs.

const scope: Scope = {
  trigger: { priority: "high", labels: ["bug", "ui"], count: 3, empty: "", zero: 0, nothing: null },
  fetch_issue: { title: "Crash on save", number: 42, tags: [{ name: "a" }, { name: "b" }, { other: 1 }] },
  skipped: null,
  list: [1, 2, 3],
  text: "hello",
  flag: false,
};

const run = (expression: string) => evaluate(expression, scope);
/** `1` inside `depth` pairs of parentheses. */
const parens = (depth: number) => `${"(".repeat(depth)}1${")".repeat(depth)}`;

/** The message `fn` throws, after checking that it is an ExprError. */
function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ExprError);
    return (error as Error).message;
  }
  throw new Error("expected an ExprError");
}

describe("literals and names", () => {
  it("reads numbers, texts with escapes, true, false and null", () => {
    expect(run("12")).toBe(12);
    expect(run("3.5")).toBe(3.5);
    expect(run(`"a\\n\\t\\\\\\"b"`)).toBe("a\n\t\\\"b");
    expect(run(`'it\\'s'`)).toBe("it's");
    expect(run("true")).toBe(true);
    expect(run("false")).toBe(false);
    expect(run("null")).toBe(null);
  });

  it("looks names up in the scope, null included", () => {
    expect(run("text")).toBe("hello");
    expect(run("skipped")).toBe(null);
  });

  it("names an unknown root name and lists the known ones", () => {
    const message = errorOf(() => run("fetch_isue.title"));
    expect(message).toContain('"fetch_isue"');
    expect(message).toContain("trigger, fetch_issue, skipped, list, text, flag");
    expect(message).toContain("(at character 1)");
  });

  it("says nothing can be read when the scope is empty", () => {
    expect(errorOf(() => evaluate("x", {}))).toContain("Nothing can be read here");
  });

  it("reads words that are function names as plain names unless followed by a parenthesis", () => {
    expect(evaluate("if + default + not", { if: 1, default: 2, not: 3 })).toBe(6);
  });
});

describe("access", () => {
  it("reads properties, keys and indexes", () => {
    expect(run("fetch_issue.title")).toBe("Crash on save");
    expect(run(`fetch_issue["number"]`)).toBe(42);
    expect(run("list[0]")).toBe(1);
    expect(run("list[1 + 1]")).toBe(3);
    expect(run("fetch_issue.tags[1].name")).toBe("b");
  });

  it("counts negative indexes from the end", () => {
    expect(run("list[-1]")).toBe(3);
    expect(run("text[-2]")).toBe("l");
  });

  it("is lenient: anything absent is null", () => {
    expect(run("skipped.title")).toBe(null);
    expect(run("skipped.a.b.c")).toBe(null);
    expect(run("trigger.missing")).toBe(null);
    expect(run("list[10]")).toBe(null);
    expect(run("list[-10]")).toBe(null);
    expect(run("list[0.5]")).toBe(null);
    expect(run(`list["0"]`)).toBe(null);
    expect(run("text.length")).toBe(null);
    expect(run("trigger.count.x")).toBe(null);
    expect(run("flag.x")).toBe(null);
  });

  it("indexes a text by character", () => {
    expect(run("text[0]")).toBe("h");
    expect(run("text[5]")).toBe(null);
  });

  it("reads an object's key by number", () => {
    expect(evaluate("o[1]", { o: { "1": "one" } })).toBe("one");
  });

  it("allows true, false and null as property names after a dot", () => {
    expect(evaluate("o.null", { o: { null: 1 } })).toBe(1);
  });

  it("reads own properties only, so nothing reaches a prototype or a function", () => {
    for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      expect(run(`trigger.${key}`)).toBe(null);
      expect(run(`trigger["${key}"]`)).toBe(null);
      expect(run(`list.${key}`)).toBe(null);
      expect(run(`text.${key}`)).toBe(null);
    }
    expect(run("list.length")).toBe(null);
    expect(run("trigger.constructor.constructor")).toBe(null);
    expect(errorOf(() => run("constructor"))).toContain('no step or value named "constructor"');
    expect(errorOf(() => run("__proto__"))).toContain('no step or value named "__proto__"');
  });

  it("reads a key named __proto__ as data", () => {
    const data = JSON.parse(`{"__proto__": {"x": 1}}`) as Scope;
    expect(evaluate("d.__proto__.x", { d: data })).toBe(1);
  });

  it("refuses to call anything but a built-in function", () => {
    expect(errorOf(() => run("trigger.toString()"))).toContain("Only the built-in functions can be called");
    expect(errorOf(() => run("text.constructor()"))).toContain("Only the built-in functions can be called");
    expect(errorOf(() => run(`trigger["toString"]()`))).toContain("Only the built-in functions can be called");
    expect(errorOf(() => run("(length)(text)"))).toContain("Only the built-in functions can be called");
    expect(errorOf(() => run("length(text)(1)"))).toContain("Only the built-in functions can be called");
  });

  it("names an unknown function and lists the built-ins", () => {
    const message = errorOf(() => run("eval(text)"));
    expect(message).toContain('There is no function named "eval"');
    expect(message).toContain("length, isEmpty, contains");
  });
});

describe("lists", () => {
  it("writes a list in brackets, empty or of any values, nested", () => {
    expect(run("[]")).toEqual([]);
    expect(run(`[1, "two", trigger.count, null, [list[0], []]]`)).toEqual([1, "two", 3, null, [1, []]]);
    expect(run("length([text, text])")).toBe(2);
    expect(run("[1, 2] == [1, 2]")).toBe(true);
  });

  it("indexes a list literal, and a value by one", () => {
    expect(run("[10, 20, 30][1]")).toBe(20);
    expect(run("list[[2][0]]")).toBe(3);
    expect(run("[][0]")).toBe(null);
  });

  // What the field report's review step wrote: a list as a fallback.
  it("gives a list as a fallback", () => {
    expect(run("get(fetch_issue, 'copy.variants', [])")).toEqual([]);
    expect(run("skipped ?? ['none']")).toEqual(["none"]);
    expect(renderJson("{{ default(skipped, []) }}", scope)).toEqual([]);
    expect(renderJson('{"items": "{{ [trigger.priority, text] }}"}', scope)).toEqual({ items: ["high", "hello"] });
    expect(renderTemplate("{{ [1, 'a'] }}", scope)).toBe('[1,"a"]');
  });

  it("says what is wrong with a list that is not closed or not separated", () => {
    expect(checkExpression("[1, 2")).toBe(`Expected "]" to close the list that starts at character 1, but found the end of the expression (at character 6)`);
    expect(checkExpression("[1 2]")).toContain(`Expected "]" to close the list that starts at character 1, but found "2"`);
    expect(checkExpression("[1, ]")).toContain(`Expected a value but found "]"`);
    expect(checkExpression("[, 1]")).toContain(`Expected a value but found ","`);
    // No object literals: braces are a template's.
    expect(checkExpression("{ a: 1 }")).toContain(`Unexpected character "{"`);
  });

  it("nests no deeper than any expression may", () => {
    expect(checkExpression(`${"[".repeat(64)}1${"]".repeat(64)}`)).toBe(null);
    expect(checkExpression(`${"[".repeat(65)}1${"]".repeat(65)}`)).toContain("nested more than 64 levels deep");
  });

  // A list's items are taken as they are, so one large value listed many times is measured.
  it("refuses a list longer than a text may be as JSON", () => {
    const big = { big: "x".repeat(300_000) };
    expect(evaluate("[big, big, big]", big)).toHaveLength(3);
    expect(errorOf(() => evaluate("[big, big, big, big]", big))).toBe("The list would be longer than 1,000,000 characters as JSON (at character 1)");
    expect(errorOf(() => evaluate("[[big, big], [big, big]]", big))).toContain("The list would be longer than 1,000,000 characters as JSON");
  });

  it("renames and reads the names inside a list", () => {
    expect(renameInTemplate("{{ [fetch, fetch.x, other][0] }}", "fetch", "source", false)).toBe("{{ [source, source.x, other][0] }}");
    expect(renameInJson('"{{ [fetch] }}"', "fetch", "source")).toBe('"{{ [source] }}"');
    expect(referencedNames("[a, b.c, [d]][e]", true)).toEqual(["a", "b", "d", "e"]);
  });
});

describe("operators", () => {
  it("does arithmetic on numbers", () => {
    expect(run("7 + 2")).toBe(9);
    expect(run("7 - 2")).toBe(5);
    expect(run("7 * 2")).toBe(14);
    expect(run("7 / 2")).toBe(3.5);
    expect(run("7 % 2")).toBe(1);
    expect(run("-trigger.count")).toBe(-3);
    expect(run("--3")).toBe(3);
  });

  it("binds * / % tighter than + -, and both tighter than comparison", () => {
    expect(run("1 + 2 * 3")).toBe(7);
    expect(run("(1 + 2) * 3")).toBe(9);
    expect(run("10 - 4 % 3")).toBe(9);
    expect(run("1 + 2 < 2 * 2")).toBe(true);
  });

  it("associates arithmetic to the left", () => {
    expect(run("10 - 4 - 3")).toBe(3);
    expect(run("24 / 4 / 2")).toBe(3);
  });

  it("binds unary operators tighter than binary ones, and postfix access tighter still", () => {
    expect(run("-2 * 3")).toBe(-6);
    expect(run("-list[0] + 5")).toBe(4);
    expect(run("!flag && true")).toBe(true);
    expect(run("!trigger.priority")).toBe(false);
  });

  it("concatenates when either side of + is a text, writing the other as a template does", () => {
    expect(run(`"n=" + 1`)).toBe("n=1");
    expect(run(`1 + "x"`)).toBe("1x");
    expect(run(`"a" + null`)).toBe("a");
    expect(run(`"a" + true`)).toBe("atrue");
    expect(run(`"l=" + list`)).toBe("l=[1,2,3]");
  });

  it("refuses + on anything else", () => {
    expect(errorOf(() => run("1 + true"))).toBe(`"+" adds two numbers or joins texts, but got the number 1 and true (at character 3)`);
    expect(errorOf(() => run("list + list"))).toContain("a list of 3 items and a list of 3 items");
    expect(errorOf(() => run("null + 1"))).toContain("null and the number 1");
  });

  it("refuses - * / % on anything but numbers", () => {
    expect(errorOf(() => run(`"6" - 1`))).toBe(`"-" needs two numbers, but got the text "6" and the number 1 (at character 5)`);
    expect(errorOf(() => run("2 * null"))).toContain('"*" needs two numbers');
    expect(errorOf(() => run(`-"a"`))).toBe(`"-" needs a number, but got the text "a" (at character 1)`);
  });

  it("refuses to divide by zero", () => {
    expect(errorOf(() => run("1 / 0"))).toBe("Cannot divide by zero (at character 3)");
    expect(errorOf(() => run("1 % 0"))).toContain("Cannot divide by zero");
  });

  it("refuses a result that is not a finite number", () => {
    const big = "9".repeat(300);
    expect(errorOf(() => run(`${big} * ${big}`))).toContain('The result of "*" is too large');
    expect(errorOf(() => run("9".repeat(400)))).toContain("is too large");
  });

  it("compares two numbers or two texts", () => {
    expect(run("1 < 2")).toBe(true);
    expect(run("2 <= 2")).toBe(true);
    expect(run("1 > 2")).toBe(false);
    expect(run("2 >= 3")).toBe(false);
    expect(run(`"apple" < "banana"`)).toBe(true);
    expect(run(`"b" >= "b"`)).toBe(true);
  });

  it("refuses to compare anything else, saying what was compared", () => {
    expect(errorOf(() => run(`1 < "2"`))).toBe(`"<" compares two numbers or two texts, but got the number 1 and the text "2" (at character 3)`);
    expect(errorOf(() => run("skipped >= 0"))).toContain("null and the number 0");
  });

  it("compares structurally with == and != and never coerces", () => {
    expect(run(`1 == "1"`)).toBe(false);
    expect(run("0 == false")).toBe(false);
    expect(run("null == false")).toBe(false);
    expect(run(`list == split("1,2,3", ",")`)).toBe(false);
    expect(evaluate("a == b", { a: [1, { x: [2] }], b: [1, { x: [2] }] })).toBe(true);
    expect(evaluate("a == b", { a: { x: 1, y: 2 }, b: { y: 2, x: 1 } })).toBe(true);
    expect(evaluate("a == b", { a: { x: 1 }, b: { x: 1, y: 2 } })).toBe(false);
    expect(evaluate("a == b", { a: { x: null }, b: { y: null } })).toBe(false);
    expect(evaluate("a == b", { a: [1, 2], b: [1, 2, 3] })).toBe(false);
    expect(evaluate("a == b", { a: [], b: {} })).toBe(false);
    expect(run(`trigger.priority != "low"`)).toBe(true);
  });

  it("returns the deciding operand from && and ||, with JavaScript truthiness", () => {
    expect(run(`"a" && "b"`)).toBe("b");
    expect(run(`"" && "b"`)).toBe("");
    expect(run(`0 || "fallback"`)).toBe("fallback");
    expect(run(`null || false`)).toBe(false);
    expect(run(`"x" || "y"`)).toBe("x");
    expect(evaluate("a && 1", { a: [] })).toBe(1);
    expect(evaluate("a && 1", { a: {} })).toBe(1);
  });

  it("falls back with ?? only for null", () => {
    expect(run(`skipped ?? "none"`)).toBe("none");
    expect(run(`trigger.zero ?? 5`)).toBe(0);
    expect(run(`trigger.empty ?? "x"`)).toBe("");
  });

  it("short-circuits &&, ||, ?? and ?:", () => {
    // Each right-hand side would throw if it were worked out.
    expect(run("false && 1 / 0")).toBe(false);
    expect(run("true || 1 / 0")).toBe(true);
    expect(run("1 ?? 1 / 0")).toBe(1);
    expect(run("true ? 1 : 1 / 0")).toBe(1);
    expect(run("false ? 1 / 0 : 2")).toBe(2);
    expect(run("if(true, 1, 1 / 0)")).toBe(1);
    expect(run("if(skipped, skipped.x + 1, 0)")).toBe(0);
  });

  it("orders ?: below ??, ?? below ||, || below &&, && below ==", () => {
    expect(run("skipped ?? true ? 1 : 2")).toBe(1);
    expect(run("skipped ?? 0 || 5")).toBe(5);
    expect(run("false || true && false")).toBe(false);
    expect(run("true || true && false")).toBe(true);
    expect(run("1 == 1 && 2 == 3")).toBe(false);
    expect(run("1 < 2 == true")).toBe(true);
  });

  it("associates ?: to the right", () => {
    expect(run(`false ? "a" : true ? "b" : "c"`)).toBe("b");
    expect(run(`true ? false ? "a" : "b" : "c"`)).toBe("b");
  });
});

describe("syntax errors", () => {
  it("say what is wrong and where, in plain words", () => {
    expect(checkExpression("length(text")).toBe(`Expected ")" after the arguments of length, but found the end of the expression (at character 12)`);
    expect(checkExpression("length(a b)")).toBe(`Expected ")" after the arguments of length, but found "b" (at character 10)`);
    expect(checkExpression("(1 + 2")).toBe(`Expected ")" to close the "(" at character 1, but found the end of the expression (at character 7)`);
    expect(checkExpression("list[0")).toContain(`Expected "]" to close the "[" at character 5`);
    expect(checkExpression("a ? b")).toContain(`Expected ":" to go with the "?" at character 3`);
    expect(checkExpression("1 +")).toBe("The expression ends where a value was expected (at character 4)");
    expect(checkExpression("* 2")).toBe(`Expected a value but found "*" (at character 1)`);
    expect(checkExpression("a b")).toBe(`Unexpected "b" after a complete expression (at character 3)`);
    expect(checkExpression("a.")).toContain(`Expected a name after "."`);
    expect(checkExpression("a.1")).toContain(`Expected a name after "."`);
    expect(checkExpression(`"open`)).toBe("The text that starts (at character 1) has no closing \"");
    expect(checkExpression(`"\\q"`)).toContain(`Unknown escape "\\q"`);
    expect(checkExpression("a # b")).toBe(`Unexpected character "#" (at character 3)`);
    expect(checkExpression("")).toBe("The expression is empty (at character 1)");
    expect(checkExpression("   ")).toBe("The expression is empty (at character 1)");
  });

  it("point out operators from other languages", () => {
    expect(checkExpression("a = 1")).toBe(`Write "==" instead of "=" (at character 3)`);
    expect(checkExpression("a === 1")).toBe(`Write "==" instead of "===" (at character 3)`);
    expect(checkExpression("a !== 1")).toBe(`Write "!=" instead of "!==" (at character 3)`);
    expect(checkExpression("a & b")).toBe(`Write "&&" instead of "&" (at character 3)`);
    expect(checkExpression("a | b")).toBe(`Write "||" instead of "|" (at character 3)`);
  });

  it("check a function's number of arguments when parsing", () => {
    expect(checkExpression("length(a, b)")).toBe("length takes 1 argument, but was given 2: write length(value) (at character 1)");
    expect(checkExpression("slice(a)")).toBe("slice takes 2 or 3 arguments, but was given 1: write slice(value, start, end?) (at character 1)");
    expect(checkExpression("min()")).toBe("min takes at least 1 arguments, but was given 0: write min(numbers…) (at character 1)");
    expect(checkExpression("now(1)")).toContain("now takes 0 arguments");
  });

  it("accept a well-formed expression without needing its names", () => {
    expect(checkExpression(`trigger.priority == "high" && length(trigger.labels) > 0`)).toBe(null);
    expect(checkExpression("unknown_step.x")).toBe(null);
  });
});

describe("functions", () => {
  it("lists every function with a signature and a description", () => {
    expect(FUNCTIONS.map((fn) => fn.name)).toEqual([
      "length", "isEmpty", "contains", "startsWith", "endsWith", "lower", "upper", "trim", "replace", "split", "join",
      "slice", "first", "last", "keys", "values", "pluck", "get", "default", "not", "string", "number", "json",
      "parseJson", "min", "max", "round", "now", "if",
    ]);
    expect(FUNCTIONS.find((fn) => fn.name === "contains")?.signature).toBe("contains(value, part)");
    for (const fn of FUNCTIONS) {
      expect(fn.signature.startsWith(`${fn.name}(`)).toBe(true);
      expect(fn.description.length).toBeGreaterThan(10);
    }
  });

  it("length counts characters, items and keys, and null as 0", () => {
    expect(run("length(text)")).toBe(5);
    expect(run("length(list)")).toBe(3);
    expect(run("length(trigger)")).toBe(6);
    expect(run("length(skipped)")).toBe(0);
    expect(errorOf(() => run("length(3)"))).toBe("length needs a text, list or object as its first argument, but got the number 3 (at character 1)");
  });

  it("isEmpty is true for null, empty text, empty list and empty object", () => {
    expect(evaluate("isEmpty(a) && isEmpty(b) && isEmpty(c) && isEmpty(d)", { a: null, b: "", c: [], d: {} })).toBe(true);
    expect(run("isEmpty(text)")).toBe(false);
    expect(run("isEmpty(0)")).toBe(false);
    expect(run("isEmpty(false)")).toBe(false);
    expect(run("isEmpty(list)")).toBe(false);
  });

  it("contains finds a substring, a list member by deep equality, or an own key", () => {
    expect(run(`contains(text, "ell")`)).toBe(true);
    expect(run(`contains(text, "x")`)).toBe(false);
    expect(run(`contains(trigger.labels, "bug")`)).toBe(true);
    expect(evaluate("contains(a, b)", { a: [{ x: [1] }], b: { x: [1] } })).toBe(true);
    expect(run(`contains(trigger, "priority")`)).toBe(true);
    expect(run(`contains(trigger, "toString")`)).toBe(false);
    expect(errorOf(() => run("contains(text, 1)"))).toContain("contains needs text as its second argument, but got the number 1");
    expect(errorOf(() => run(`contains(skipped, "a")`))).toContain("contains needs a text, list or object as its first argument, but got null");
  });

  it("startsWith and endsWith compare text", () => {
    expect(run(`startsWith(text, "he")`)).toBe(true);
    expect(run(`endsWith(text, "lo")`)).toBe(true);
    expect(run(`endsWith(text, "he")`)).toBe(false);
    expect(errorOf(() => run(`startsWith(1, "a")`))).toContain("startsWith needs text as its first argument, but got the number 1");
  });

  it("lower, upper and trim change text", () => {
    expect(run(`lower("AbC")`)).toBe("abc");
    expect(run(`upper("AbC")`)).toBe("ABC");
    expect(run(`trim("  a b \\n")`)).toBe("a b");
    expect(errorOf(() => run("upper(list)"))).toContain("upper needs text as its first argument, but got a list of 3 items");
  });

  it("replace replaces every literal occurrence", () => {
    expect(run(`replace("a.b.c", ".", "-")`)).toBe("a-b-c");
    expect(run(`replace("aaa", "a", "$&")`)).toBe("$&$&$&");
    expect(errorOf(() => run(`replace(text, "", "x")`))).toContain("replace needs some text to find");
    expect(errorOf(() => run(`replace(text, "l", 1)`))).toContain("replace needs text as its third argument");
  });

  it("split cuts text at a separator, or into characters", () => {
    expect(run(`split("a,b,,c", ",")`)).toEqual(["a", "b", "", "c"]);
    expect(run(`split("ab", "")`)).toEqual(["a", "b"]);
    expect(errorOf(() => run("split(text, null)"))).toContain("split needs text as its second argument, but got null");
  });

  it("join writes items as a template does", () => {
    expect(evaluate(`join(a, ", ")`, { a: ["x", 1, true, null, [1]] })).toBe("x, 1, true, , [1]");
    expect(errorOf(() => run(`join(text, ",")`))).toContain("join needs a list as its first argument");
  });

  it("slice takes part of a text or a list", () => {
    expect(run("slice(text, 1, 3)")).toBe("el");
    expect(run("slice(text, -2)")).toBe("lo");
    expect(run("slice(list, 1)")).toEqual([2, 3]);
    expect(errorOf(() => run("slice(text, 0.5)"))).toContain("slice needs a whole number as its second argument, but got the number 0.5");
    expect(errorOf(() => run("slice(3, 0)"))).toContain("slice needs a text or list as its first argument");
  });

  it("first and last read a list's ends, null when it is empty", () => {
    expect(run("first(list)")).toBe(1);
    expect(run("last(list)")).toBe(3);
    expect(evaluate("first(a)", { a: [] })).toBe(null);
    expect(evaluate("last(a)", { a: [] })).toBe(null);
    expect(errorOf(() => run("first(skipped)"))).toContain("first needs a list as its first argument, but got null");
  });

  it("keys and values list an object's own entries", () => {
    expect(evaluate("keys(o)", { o: { a: 1, b: 2 } })).toEqual(["a", "b"]);
    expect(evaluate("values(o)", { o: { a: 1, b: 2 } })).toEqual([1, 2]);
    expect(errorOf(() => run("keys(list)"))).toContain("keys needs an object as its first argument");
  });

  it("pluck reads each item's key, with null where it is absent", () => {
    expect(run(`pluck(fetch_issue.tags, "name")`)).toEqual(["a", "b", null]);
    expect(evaluate("pluck(a, 0)", { a: [[1], [], "xy"] })).toEqual([1, null, "x"]);
    expect(run(`pluck(fetch_issue.tags, "constructor")`)).toEqual([null, null, null]);
    expect(errorOf(() => run(`pluck(fetch_issue.tags, null)`))).toContain("pluck needs a text or number as its second argument");
  });

  it("get follows a dotted path, with a fallback when nothing is there", () => {
    expect(run(`get(fetch_issue, "tags.1.name")`)).toBe("b");
    expect(run(`get(fetch_issue, "tags.-1.other")`)).toBe(1);
    expect(run(`get(fetch_issue, "tags.9.name")`)).toBe(null);
    expect(run(`get(fetch_issue, "tags.9.name", "none")`)).toBe("none");
    expect(run(`get(list, 0)`)).toBe(1);
    expect(run(`get(trigger, "")`)).toEqual(scope.trigger);
    expect(evaluate(`get(o, "01")`, { o: { "01": "kept" } })).toBe("kept");
    expect(run(`get(trigger, "__proto__.constructor")`)).toBe(null);
    expect(errorOf(() => run("get(trigger, true)"))).toContain('get needs a path such as "a.b.0" as its second argument');
  });

  it("default replaces null and empty text only", () => {
    expect(run(`default(skipped, "x")`)).toBe("x");
    expect(run(`default(trigger.empty, "x")`)).toBe("x");
    expect(run(`default(trigger.zero, "x")`)).toBe(0);
    expect(run(`default(flag, "x")`)).toBe(false);
  });

  it("not negates truthiness", () => {
    expect(run("not(trigger.empty)")).toBe(true);
    expect(run("not(list)")).toBe(false);
  });

  it("string writes a value as a template does", () => {
    expect(run("string(12)")).toBe("12");
    expect(run("string(skipped)")).toBe("");
    expect(run("string(trigger.labels)")).toBe(`["bug","ui"]`);
  });

  it("number reads numbers and numeric text, and nothing else", () => {
    expect(run("number(4)")).toBe(4);
    expect(run(`number(" 42 ")`)).toBe(42);
    expect(run(`number("-1.5e2")`)).toBe(-150);
    expect(errorOf(() => run(`number("12abc")`))).toContain('number needs a number or a text that holds one as its first argument, but got the text "12abc"');
    expect(errorOf(() => run(`number("")`))).toContain("number needs a number");
    expect(errorOf(() => run(`number("0x10")`))).toContain("number needs a number");
    expect(errorOf(() => run(`number(true)`))).toContain("but got true");
  });

  it("json writes indented JSON and parseJson reads it", () => {
    expect(evaluate("json(o)", { o: { a: [1] } })).toBe('{\n  "a": [\n    1\n  ]\n}');
    expect(run(`parseJson("{\\"a\\": [1, 2]}")`)).toEqual({ a: [1, 2] });
    expect(errorOf(() => run(`parseJson("{nope")`))).toMatch(/^parseJson could not read the text as JSON: .+ \(at character 1\)$/);
    expect(errorOf(() => run("parseJson(1)"))).toContain("parseJson needs text as its first argument");
  });

  it("min and max take numbers or one list of numbers", () => {
    expect(run("min(3, 1, 2)")).toBe(1);
    expect(run("max(3, 1, 2)")).toBe(3);
    expect(run("max(list)")).toBe(3);
    expect(run("min(7)")).toBe(7);
    expect(evaluate("max(a)", { a: Array.from({ length: 200_000 }, (_, index) => index) })).toBe(199_999);
    expect(errorOf(() => evaluate("min(a)", { a: [] }))).toContain("min needs at least one number");
    expect(errorOf(() => run(`max(1, "2")`))).toContain('max needs numbers, but item 2 is the text "2"');
  });

  it("round rounds half away from zero, to whole numbers or to digits", () => {
    expect(run("round(2.5)")).toBe(3);
    expect(run("round(-2.5)")).toBe(-3);
    expect(run("round(3.14159, 2)")).toBe(3.14);
    expect(evaluate("round(huge, 15)", { huge: 1e300 })).toBe(1e300);
    expect(errorOf(() => run("round(1, 16)"))).toContain("round needs from 0 to 15 digits, but got 16");
    expect(errorOf(() => run(`round("1")`))).toContain("round needs a number as its first argument");
  });

  it("now gives the current time as ISO text", () => {
    const before = Date.now();
    const now = run("now()");
    expect(typeof now).toBe("string");
    expect(Date.parse(now as string)).toBeGreaterThanOrEqual(before - 1);
  });

  it("if picks a branch by truthiness", () => {
    expect(run(`if(list, "yes", "no")`)).toBe("yes");
    expect(run(`if(trigger.zero, "yes", "no")`)).toBe("no");
  });

  it("puts the function's name and position in front of an error from inside it", () => {
    expect(errorOf(() => run(`1 + lower(2)`))).toBe("lower needs text as its first argument, but got the number 2 (at character 5)");
  });
});

describe("templates", () => {
  it("replaces each {{ expression }} and keeps the text around it exactly", () => {
    expect(renderTemplate("Issue #{{ fetch_issue.number }}: {{fetch_issue.title}}!  ", scope)).toBe("Issue #42: Crash on save!  ");
    expect(renderTemplate("no templates { } }} here", scope)).toBe("no templates { } }} here");
    expect(renderTemplate("", scope)).toBe("");
  });

  it("writes text as is, numbers and booleans as words, null as nothing and lists and objects as compact JSON", () => {
    expect(renderTemplate("[{{ text }}|{{ 1.5 }}|{{ flag }}|{{ skipped }}|{{ list }}|{{ fetch_issue.tags[0] }}]", scope))
      .toBe(`[hello|1.5|false||[1,2,3]|{"name":"a"}]`);
  });

  it("closes a template at the first }} outside a string literal", () => {
    expect(renderTemplate(`{{ "}}" + text }}`, scope)).toBe("}}hello");
    expect(renderTemplate(`{{ '\\'}}' }}`, scope)).toBe("'}}");
    expect(renderTemplate(`{{ "{{" }} literal`, scope)).toBe("{{ literal");
  });

  it("throws for an unclosed {{", () => {
    expect(errorOf(() => renderTemplate("a {{ text", scope))).toBe(`The "{{" at character 3 has no closing "}}"`);
    expect(errorOf(() => renderTemplate(`{{ "}} }}`, scope))).toContain("has no closing");
  });

  it("reports an expression's problem at its position in the whole text", () => {
    expect(checkTemplate("Hello {{ length(text }}")).toBe(
      `Expected ")" after the arguments of length, but found the end of the expression (at character 22)`,
    );
    expect(errorOf(() => renderTemplate("ab {{ nope }}", scope))).toContain("(at character 7)");
    expect(checkTemplate("x {{ }} y")).toBe("The expression is empty (at character 5)");
  });

  it("checks without a scope", () => {
    expect(checkTemplate("Hi {{ anyone.name }}")).toBe(null);
    expect(checkTemplate("plain")).toBe(null);
    expect(checkTemplate("a {{ b")).toBe(`The "{{" at character 3 has no closing "}}"`);
  });
});

describe("JSON settings", () => {
  it("keeps the type of a lone {{ expression }}", () => {
    expect(renderJson("{{ list }}", scope)).toEqual([1, 2, 3]);
    expect(renderJson("  {{ fetch_issue.number }}\n", scope)).toBe(42);
    expect(renderJson("{{ skipped }}", scope)).toBe(null);
  });

  it("parses JSON and renders its string values, keeping the type of each lone expression", () => {
    const text = `{"title": "{{ fetch_issue.title }}", "count": "{{ trigger.count }}", "note": "#{{ trigger.count }}",
      "labels": ["{{ trigger.labels }}", "x"], "n": 1, "b": true, "z": null, "{{ text }}": "key kept"}`;
    expect(renderJson(text, scope)).toEqual({
      title: "Crash on save",
      count: 3,
      note: "#3",
      labels: [["bug", "ui"], "x"],
      n: 1,
      b: true,
      z: null,
      "{{ text }}": "key kept",
    });
  });

  it("treats empty text as null", () => {
    expect(renderJson("", scope)).toBe(null);
    expect(renderJson("  \n", scope)).toBe(null);
  });

  it("keeps a __proto__ key as an own key", () => {
    const rendered = renderJson(`{"__proto__": {"x": "{{ text }}"}}`, scope) as Record<string, unknown>;
    expect(Object.hasOwn(rendered, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(rendered)).toBe(Object.prototype);
    expect(rendered["__proto__"]).toEqual({ x: "hello" });
  });

  it("says why invalid JSON is invalid", () => {
    expect(errorOf(() => renderJson(`{"a": }`, scope))).toMatch(/^The JSON is not valid: ./);
  });

  it("names the place of a problem inside the JSON", () => {
    expect(errorOf(() => renderJson(`{"a": {"b": ["x", "{{ nope }}"]}}`, scope))).toMatch(/^In a\.b\[1\]: There is no step or value named "nope"/);
  });

  it("checks the JSON and each template in it", () => {
    expect(checkJson(`{"a": "{{ x.y }}"}`)).toBe(null);
    expect(checkJson("{{ x }}")).toBe(null);
    expect(checkJson("")).toBe(null);
    expect(checkJson(`{"a": "{{ x. }}"}`)).toMatch(/^In a: Expected a name after "."/);
    expect(checkJson(`{"a": "{{ x"}`)).toBe(`In a: The "{{" at character 1 has no closing "}}"`);
    expect(checkJson("{{ length( }}")).toContain("The expression ends where a value was expected");
    expect(checkJson(`{"a": }`)).toMatch(/^The JSON is not valid: /);
  });

  it("checks plain JSON when templates are off", () => {
    expect(checkJson(`{"a": "{{ x. }}"}`, false)).toBe(null);
    expect(checkJson("{{ x }}", false)).toMatch(/^The JSON is not valid: /);
    expect(checkJson("   ", false)).toBe(null);
    expect(checkJson("[1, 2]", false)).toBe(null);
  });
});

describe("renaming", () => {
  it("renames a root name in each template and nothing else", () => {
    const text = `from {{ from.title }} and {{ x.from }} and {{ "from" }} and {{ from["from"] + from }}`;
    expect(renameInTemplate(text, "from", "to", false)).toBe(`from {{ to.title }} and {{ x.from }} and {{ "from" }} and {{ to["from"] + to }}`);
  });

  it("leaves a function of the same name alone", () => {
    expect(renameInTemplate("length(length)", "length", "size", true)).toBe("length(size)");
    expect(renameInTemplate("{{ length (length) }}", "length", "size", false)).toBe("{{ length (size) }}");
  });

  it("renames in a bare expression, keeping its spacing byte for byte", () => {
    expect(renameInTemplate(`  old.a==1&&   old ?old:"old"`, "old", "new", true)).toBe(`  new.a==1&&   new ?new:"old"`);
  });

  it("matches whole names only", () => {
    expect(renameInTemplate("{{ a + ab + a_b }}", "a", "z", false)).toBe("{{ z + ab + a_b }}");
  });

  it("leaves an expression it cannot tokenize as it was, and renames the others", () => {
    expect(renameInTemplate("{{ a # a }} {{ a }}", "a", "b", false)).toBe("{{ a # a }} {{ b }}");
    expect(renameInTemplate(`a "unclosed`, "a", "b", true)).toBe(`a "unclosed`);
  });

  it("leaves text after an unclosed {{ alone", () => {
    expect(renameInTemplate("{{ a }} {{ a", "a", "b", false)).toBe("{{ b }} {{ a");
  });

  it("renames in a json setting's text", () => {
    expect(renameInTemplate(`{"a": "{{ a.x }}", "list": ["{{ a }}"]}`, "a", "b", false)).toBe(`{"a": "{{ b.x }}", "list": ["{{ b }}"]}`);
  });
});

// A `json` setting's strings are read after the JSON is parsed, so an expression there is written
// with its quotes escaped, and has to be renamed in as the expression it is once decoded.
describe("renaming in a JSON setting", () => {
  it("renames inside a string whose expression holds escaped quotes", () => {
    const text = '["{{ get(fetch, \\"title\\") }}", "{{ fetch.n }} of {{ other }}"]';
    const renamed = renameInJson(text, "fetch", "source");
    expect(renamed).toBe('["{{ get(source, \\"title\\") }}", "{{ source.n }} of {{ other }}"]');
    expect(renderJson(renamed, { source: { title: "T", n: 1 }, other: 2 })).toEqual(["T", "1 of 2"]);
  });

  it("leaves keys, strings that read nothing renamed, and the layout as they were", () => {
    const text = '{\n  "{{ fetch }}": "{{ fetch.id }}",\n  "note": "fetch \\u00e9 {{ other }}",   "n": 1\n}';
    expect(renameInJson(text, "fetch", "source")).toBe('{\n  "{{ fetch }}": "{{ source.id }}",\n  "note": "fetch \\u00e9 {{ other }}",   "n": 1\n}');
  });

  it("renames in text that is one expression, or not yet JSON, as in a template", () => {
    expect(renameInJson("{{ fetch.items }}", "fetch", "source")).toBe("{{ source.items }}");
    expect(renameInJson('["{{ fetch }}", ', "fetch", "source")).toBe('["{{ source }}", ');
    expect(renameInJson("", "fetch", "source")).toBe("");
  });
});

describe("referenced names", () => {
  it("reads a JSON setting's names from its strings as decoded", () => {
    const text = '{"a": "{{ get(fetch, \\"title\\") }}", "list": ["{{ other.n }}", 3], "{{ key }}": "plain"}';
    expect(referencedNames(text, false, true)).toEqual(["fetch", "other"]);
    expect(referencedNames("{{ fetch.items }}", false, true)).toEqual(["fetch"]);
  });

  it("lists root names once each, in order of first use", () => {
    expect(referencedNames(`{{ b.x + a }} {{ length(c) }} {{ b }} {{ true && null }}`, false)).toEqual(["b", "a", "c"]);
  });

  it("skips function names, property names and literals", () => {
    expect(referencedNames(`contains(trigger.labels, "bug") && if(flag, x.y, false)`, true)).toEqual(["trigger", "flag", "x"]);
  });

  it("ignores text outside templates and expressions it cannot tokenize", () => {
    expect(referencedNames("a {{ b }} c {{ # }} {{ d", false)).toEqual(["b"]);
    expect(referencedNames("a # b", true)).toEqual([]);
  });
});

/** A JSON list that reads `name` `times` times over. */
const reading = (name: string, times: number) => JSON.stringify(Array.from({ length: times }, () => `{{ ${name} }}`));

describe("limits", () => {
  // An expression's value is taken as it is, not copied, so the same large value can be read any
  // number of times for nothing: what a JSON setting fills in is counted as it is filled in.
  it("refuses a JSON setting whose expressions fill in more than a text may hold between them", () => {
    const big = { big: Array.from({ length: 200 }, () => "x".repeat(1_000)) };
    expect(renderJson(reading("big", 4), big)).toHaveLength(4);
    expect(() => renderJson(reading("big", 5), big)).toThrow(/In \[4\]: The value would be longer than 1,000,000 characters/);
    expect(() => renderJson(JSON.stringify({ a: "{{ big }}", b: Array.from({ length: 9 }, () => "{{ big }} and more") }), big)).toThrow(/longer than 1,000,000/);
    expect(() => renderJson("{{ split(text, '') }}", { text: "x".repeat(400_000) })).toThrow(/longer than 1,000,000/);
  });

  // Counted as JSON writes it: a number takes its digits, a text its escapes, a key its quotes.
  it("counts what is filled in at its length as JSON text, whatever it is made of", () => {
    const numbers = { list: Array.from({ length: 19_999 }, () => 123_456_789) };
    const once = JSON.stringify(numbers.list).length;
    expect(JSON.stringify(renderJson(reading("list", 5), numbers)).length).toBe(5 * once + 6);
    expect(() => renderJson(reading("list", 6), numbers)).toThrow(/In \[5\]: The value would be longer than 1,000,000 characters/);
    const quotes = { text: '"'.repeat(300_000) };
    expect(renderJson(reading("text", 1), quotes)).toHaveLength(1);
    expect(() => renderJson(reading("text", 2), quotes)).toThrow(/longer than 1,000,000/);
    const keyed = { rows: Array.from({ length: 30_000 }, () => ({ a_long_key_name: true })) };
    expect(renderJson("{{ rows }}", keyed)).toHaveLength(30_000);
    expect(() => renderJson(reading("rows", 2), keyed)).toThrow(/longer than 1,000,000/);
    // Exactly at the limit is within it.
    expect(renderJson("{{ text }}", { text: "x".repeat(999_998) })).toHaveLength(999_998);
    expect(() => renderJson("{{ text }}", { text: "x".repeat(999_999) })).toThrow(/longer than 1,000,000/);
  });

  it("refuses an expression over 2,000 characters", () => {
    const long = `"${"x".repeat(2_000)}"`;
    expect(checkExpression(long)).toBe("The expression is 2002 characters long; the limit is 2,000");
    expect(checkExpression(`"${"x".repeat(1_998)}"`)).toBe(null);
    expect(checkTemplate(`{{ ${long} }}`)).toContain("the limit is 2,000");
  });

  it("refuses nesting deeper than 64 levels, however it nests", () => {
    expect(checkExpression(parens(64))).toBe(null);
    expect(checkExpression(parens(65))).toContain("nested more than 64 levels deep");
    expect(checkExpression(`${"!".repeat(65)}true`)).toContain("nested more than 64 levels deep");
    expect(checkExpression(`${"-".repeat(65)}1`)).toContain("nested more than 64 levels deep");
    expect(checkExpression(`${"list[".repeat(65)}0${"]".repeat(65)}`)).toContain("nested more than 64 levels deep");
    expect(checkExpression(`${"length(".repeat(65)}1${")".repeat(65)}`)).toContain("nested more than 64 levels deep");
    expect(checkExpression(`${"a ? 1 : ".repeat(65)}2`)).toContain("nested more than 64 levels deep");
  });

  it("parses long flat expressions without deep recursion", () => {
    expect(evaluate(Array.from({ length: 600 }, () => "1").join("+"), {})).toBe(600);
    expect(evaluate(`a${".b".repeat(600)}`, { a: null })).toBe(null);
  });

  it("refuses a rendered template over 1,000,000 characters", () => {
    const big = { big: "x".repeat(600_000) };
    expect(renderTemplate("{{ big }}", big)).toHaveLength(600_000);
    expect(errorOf(() => renderTemplate("{{ big }}{{ big }}", big))).toBe("The text would be longer than 1,000,000 characters");
  });

  it("refuses to build a text over 1,000,000 characters in an expression", () => {
    const big = { big: "x".repeat(600_000), many: Array.from({ length: 2_000 }, () => "y".repeat(1_000)) };
    expect(errorOf(() => evaluate("big + big", big))).toContain(`"+" would make a text longer than 1,000,000 characters`);
    expect(errorOf(() => evaluate(`replace(big, "x", "xx")`, big))).toContain("replace would make a text longer than 1,000,000 characters");
    expect(errorOf(() => evaluate(`join(many, "")`, big))).toContain("join would make a text longer than 1,000,000 characters");
    expect(errorOf(() => evaluate("json(many)", big))).toContain("json would make a text longer than 1,000,000 characters");
  });

  it("refuses JSON nested deeper than 64 levels", () => {
    const deep = `${"[".repeat(70)}1${"]".repeat(70)}`;
    expect(errorOf(() => renderJson(deep, scope))).toContain("nested more than 64 levels deep");
    expect(checkJson(deep)).toContain("nested more than 64 levels deep");
    expect(checkJson(deep, false)).toBe(null);
  });

  it("scans adversarial templates in linear time", () => {
    const started = Date.now();
    expect(checkTemplate("{{".repeat(200_000))).toContain("has no closing");
    expect(referencedNames("{{ a }}".repeat(50_000), false)).toEqual(["a"]);
    expect(checkTemplate(`{{ "${"\\".repeat(100_000)}`)).toContain("has no closing");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
