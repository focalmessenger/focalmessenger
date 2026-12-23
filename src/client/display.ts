// Terminal display helpers for untrusted text.

/**
 * Untrusted text with terminal control characters (ANSI escapes, carriage returns) and
 * bidi marks and overrides, and line or paragraph separators made visible, so a message can't redraw or fake the lines around it.
 */
export function neutralizeControls(text: string): string {
  // Control characters are exactly what this pattern is for.
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
}

/** The same for text that belongs on one line, such as a name: a line break in it could fake the next line. */
export const oneLine = (text: string): string => neutralizeControls(text).replace(/[\n\t]+/g, " ");

/** The same for every string inside a parsed JSON value. */
export function oneLineStrings<T>(value: T): T {
  if (typeof value === "string") return oneLine(value) as T;
  if (Array.isArray(value)) return value.map(oneLineStrings) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [oneLine(k), oneLineStrings(v)])) as T;
  return value;
}

/** A name an account chose, in quotes, so that one like `Echo [house]` can't pass for our own labels. */
export const quotedName = (name: string): string => `"${oneLine(name).replace(/"/g, "'")}"`;

/** JSON that is safe on a terminal: what JSON.stringify leaves raw is escaped the way JSON allows, so it parses to the same value. */
export function printableJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
