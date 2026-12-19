import { execFileSync } from "node:child_process";

export function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "--no-lazy-fetch",
      "--no-replace-objects",
      "--literal-pathspecs",
      "-C",
      dir,
      ...args,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        LANG: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    },
  );
}

export function gitDiff(dir: string, ...args: string[]): string {
  return git(
    dir,
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    ...args,
  );
}
