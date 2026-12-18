export function plain(value: string) {
  return Array.from(value, (ch) => {
    const c = ch.codePointAt(0)!;
    return c <= 0x1f || c === 0x7f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
      ? " "
      : ch;
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}
// Treat titles and prose as data. Do not activate mentions, links, issue
// closing keywords or markup from a PR when publishing another PR.
export function markdown(value: string) {
  return plain(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*_{}[\]()!|~])/g, "\\$1")
    .replace(/#/g, "&#35;")
    .replace(/@/g, "&#64;")
    .replace(/(https?):\/\//gi, "$1&#58;//");
}

export function description(body?: string | null, allowIntro = false) {
  if (!body) return;
  const text = body.replace(/<!--[\s\S]*?-->/g, "").replace(/\r/g, "");
  const paragraph = text
    .split(/^#{1,4}[ \t]+(?:release notes|notas de (?:la )?(?:release|versión))[ \t]*$/im)[1]
    ?.split(/^#{1,4}\s/m)[0];
  if (paragraph?.trim()) return plain(paragraph);
  // Label proposal summaries as context. Review may have changed the design.
  const summary = text.split(/^#{1,4}[ \t]+(?:summary|resumen)[ \t]*$/im)[1];
  const context = (summary ?? (allowIntro ? text : undefined))?.trim().split(/\n\n|\n#|\n```/)[0];
  if (!context || /^\s*[#<[\x60]/.test(context)) return;
  const excerpt = plain(
    context
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[\x60*]/g, "")
      .replace(/^- /, ""),
  );
  if (!excerpt) return;
  return (
    "Contexto del PR original · " +
    (excerpt.length > 480 ? excerpt.slice(0, 475).replace(/\s+\S*$/, "") + "…" : excerpt)
  );
}

export function fold(label: string, lines: string[]) {
  return "<details>\n<summary>" + label + "</summary>\n\n" + lines.join("\n") + "\n\n</details>";
}
