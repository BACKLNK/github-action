// Text from the API (finding titles, rule ids, coverage notes, error messages) can quote the checked page, which anyone
// who opens a pull request controls. It reaches the PR comment and the job summary only through these helpers: one line,
// HTML and Markdown escaped, no @mentions, no #references, no autolinks, clipped.

export function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1)).trimEnd()}…` : value;
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what this removes
const oneLine =(s: string) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();

/** Untrusted text as inline Markdown: literal characters only. */
export function text(value: string, max = 300): string {
  return clip(oneLine(value), max)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/#/g, "&#35;")
    .replace(/@/g, "&#64;")
    .replace(/:\/\//g, ":&#47;&#47;")
    .replace(/([\\`*_[\]|~])/g, "\\$1");
}

/**
 * Untrusted text as a code span (rule ids, addresses): literal, never a link or mention. Inside a table cell GitHub still
 * splits on "|", so pipes are replaced with a look-alike.
 */
export function code(value: string, max = 200): string {
  const s = clip(oneLine(value), max).replace(/\|/g, "∣");
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = s.startsWith("`") || s.endsWith("`") ? " " : "";
  return s === "" ? "" : `${fence}${pad}${s}${pad}${fence}`;
}

/** A link with untrusted text to a trusted https address (BACKLNK's own pages and documentation). */
export function link(label: string, href: string): string {
  if (!/^https:\/\/[^\s()<>]+$/.test(href)) return text(label);
  return `[${text(label)}](${href})`;
}
