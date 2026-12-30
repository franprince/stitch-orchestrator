export function hunkChanges(file: { patch: string; additions: number; deletions: number }) {
  const groups: { before: string[]; after: string[]; context: string[] }[] = [];
  let old = 0,
    next = 0;
  for (const line of file.patch.split("\n")) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (header) {
      if (old || next) throw Error("Parche truncado");
      old = Number(header[1] ?? 1);
      next = Number(header[2] ?? 1);
      groups.push({ before: [], after: [], context: [] });
      continue;
    }
    const group = groups.at(-1);
    if (!group) throw Error("Falta cabecera del parche");
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (line.startsWith("-")) {
      old--;
      group.before.push(line.slice(1));
    } else if (line.startsWith("+")) {
      next--;
      group.after.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      old--;
      next--;
      // A deletion and an insertion separated by unchanged code are not
      // equivalent to an indentation edit, even if the text is identical.
      if (group.before.length || group.after.length)
        groups.push({ before: [], after: [], context: [] });
      groups.at(-1)!.context.push(line.slice(1));
    } else throw Error("Línea de parche inválida");
    if (old < 0 || next < 0) throw Error("Parche inválido");
  }
  if (
    old ||
    next ||
    !groups.length ||
    groups.reduce((n, g) => n + g.before.length, 0) !== file.deletions ||
    groups.reduce((n, g) => n + g.after.length, 0) !== file.additions
  )
    throw Error("Parche incompleto");
  return groups.filter((g) => g.before.length || g.after.length);
}
