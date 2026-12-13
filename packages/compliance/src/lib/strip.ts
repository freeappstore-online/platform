/**
 * Source-stripping helpers shared by checks that run regex against raw
 * source files. The whole class of bugs these prevent: a regex matches
 * a token (like `<meta name="viewport">`, `new Audio(`, `100vh`,
 * `@amplitude`) that lives inside a comment or a string literal —
 * never actually evaluated, but the static check fires anyway.
 *
 * Two design rules:
 *   1. All strippers preserve character positions — they replace
 *      removed bytes with spaces (newlines kept), so any `regex.index`
 *      result still refers to the same line/column in the real source.
 *   2. The strippers don't try to be a full tokenizer. They handle
 *      strings, nested template literals and regex literals, which
 *      minified bundles are full of (#1005); whether a `/` starts a regex
 *      is decided from the token before it, so a regex that opens a
 *      statement right after a `}` is still read as a division.
 */

/** Replace `<!-- ... -->` comment bodies with spaces. */
export function stripHtmlComments(src: string): string {
  const out = src.split('');
  let i = 0;
  while (i < src.length) {
    if (src[i] === '<' && src[i + 1] === '!' && src[i + 2] === '-' && src[i + 3] === '-') {
      const start = i;
      i += 4;
      while (i < src.length && !(src[i] === '-' && src[i + 1] === '-' && src[i + 2] === '>')) i++;
      i = Math.min(src.length, i + 3);
      blank(out, start, i);
      continue;
    }
    i++;
  }
  return out.join('');
}

/**
 * Replace JS/TS line + block comment bodies AND string-literal
 * contents with spaces. Use this when a regex against the source
 * shouldn't match documentation strings or commented-out code (the
 * common pattern: matching SDK names, API calls, CSS unit tokens).
 *
 * Handles single, double, and backtick strings with `\` escapes. The code
 * in a template literal's `${...}` is kept, and regex literals are untouched.
 */
export function stripCommentsAndStrings(src: string): string {
  return stripCode(src, { strings: true });
}

/**
 * Like `stripCommentsAndStrings` but preserves string contents.
 * Use when the regex needs to see string values — e.g. inspecting
 * `font-family: "Comic Sans"` inside JSX, where the string value IS
 * the thing being audited.
 */
export function stripCommentsOnly(src: string): string {
  return stripCode(src, { strings: false });
}

/**
 * Replace `/* ... *​/` comment bodies with spaces. CSS doesn't have
 * `//` line comments at the language level (some preprocessors add
 * them, but plain CSS doesn't), so this is the simpler variant.
 */
export function stripCssComments(src: string): string {
  const out = src.split('');
  let i = 0;
  while (i < src.length) {
    if (src[i] === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(src.length, i + 2);
      blank(out, start, i);
      continue;
    }
    i++;
  }
  return out.join('');
}

/**
 * Dispatch to the right stripper based on file extension. For unknown
 * extensions, falls back to `stripCommentsAndStrings` (JS-style) —
 * conservative because most source files compliance checks touch are
 * JS-flavoured.
 */
export function stripForExt(src: string, ext: string): string {
  switch (ext.toLowerCase()) {
    case '.html':
    case '.htm':
      return stripHtmlComments(src);
    case '.css':
    case '.scss':
      return stripCssComments(src);
    case '.json':
      return src; // JSON has no comments
    default:
      return stripCommentsAndStrings(src);
  }
}

/**
 * Like `stripForExt` but preserves string-literal contents — useful
 * when the regex needs to match tokens that legitimately appear inside
 * strings (e.g. `@amplitude/` inside an `import from "@amplitude/..."`,
 * which is the literal package-name string we want to catch).
 */
export function stripCommentsForExt(src: string, ext: string): string {
  switch (ext.toLowerCase()) {
    case '.html':
    case '.htm':
      return stripHtmlComments(src);
    case '.css':
    case '.scss':
      return stripCssComments(src);
    case '.json':
      return src;
    default:
      return stripCommentsOnly(src);
  }
}

/** After these a `/` starts a regex; after any other word it divides. */
const REGEX_AFTER_WORD =
  /(?:^|[^.\w$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;
/** `if (x) /re/.test(y)`: the `)` of these ends a condition, not a value. */
const CONDITION_WORD = /(?:^|[^.\w$])(?:if|while|for|with)$/;

/** Index after the regex literal opening at `start`, or -1 when the line ends first. */
function regexEnd(src: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < src.length && src[i] !== '\n'; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return i + 1;
  }
  return -1;
}

function stripCode(src: string, opts: { strings: boolean }): string {
  const out = src.split('');
  let i = 0;
  let last = -1; // the last character that isn't whitespace or a comment
  let afterCondition = false; // that character is the `)` of an `if (…)`
  const parens: boolean[] = []; // open `(`: does it hold a condition?
  const braces: boolean[] = []; // open `{`: is it a template's `${`?
  const before = () => src.slice(Math.max(0, last - 11), last + 1);

  const startsRegex = () => {
    if (last < 0) return true;
    const p = src[last]!;
    if (p === ')') return afterCondition;
    if (p === '>') return src[last - 1] === '='; // `=>`, not a JSX tag
    if (p === '+' || p === '-') return src[last - 1] !== p; // `x++ / 2`
    if (/[\w$]/.test(p)) return REGEX_AFTER_WORD.test(before());
    return '(,=:[!&|?{;*%~^'.includes(p);
  };

  // Template text from `from` to its closing backtick or the next `${`.
  const template = (from: number) => {
    i = from;
    while (i < src.length && src[i] !== '`' && !(src[i] === '$' && src[i + 1] === '{'))
      i += src[i] === '\\' ? 2 : 1;
    i = Math.min(i, src.length);
    if (opts.strings) blank(out, from, i);
    if (src[i] === '$') {
      braces.push(true);
      i++;
    }
    last = i;
    i++;
  };

  while (i < src.length) {
    const c = src[i]!;
    if (c === '/' && src[i + 1] === '/') {
      const start = i;
      while (i < src.length && src[i] !== '\n') i++;
      blank(out, start, i);
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(src.length, i + 2);
      blank(out, start, i);
      continue;
    }
    if (c === '/' && startsRegex()) {
      const end = regexEnd(src, i);
      if (end > 0) {
        last = end - 1;
        i = end;
        continue;
      }
    }
    if (c === '`') {
      template(i + 1);
      continue;
    }
    if (c === '}' && braces.pop()) {
      template(i + 1);
      continue;
    }
    // Strings are always skipped, so `//` or `/*` inside one ('https://…',
    // './icons/*.svg') isn't read as a comment; their contents are only
    // blanked when opts.strings is set.
    if (c === '"' || c === "'") {
      const start = i + 1; // keep the opening quote in place
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\' && i + 1 < src.length) i++;
        i++;
      }
      if (opts.strings) blank(out, start, i);
      last = i;
      i++; // skip closing quote
      continue;
    }
    if (c === '(') parens.push(CONDITION_WORD.test(before()));
    else if (c === ')') afterCondition = parens.pop() ?? false;
    else if (c === '{') braces.push(false);
    if (!/\s/.test(c)) last = i;
    i++;
  }
  return out.join('');
}

function blank(out: string[], from: number, to: number): void {
  for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
}
