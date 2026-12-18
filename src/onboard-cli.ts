import { register, prepareRepository } from "./onboard";
import { fullName } from "./queue";
import type { API } from "./github";

const repo = register(Bun.argv[2] || "");
const local: API = async (path, method = "GET", body) => {
  const args = [
    "gh",
    "api",
    "--method",
    method,
    "repos/" + fullName(repo) + (path ? "/" + path : ""),
  ];
  if (body) args.push("--input", "-");
  const proc = Bun.spawn(args, {
    stdin: body ? new Blob([JSON.stringify(body)]) : "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = await new Response(proc.stdout).text();
  if (await proc.exited)
    throw Error("Error de GitHub en " + method + " " + path);
  return JSON.parse(output);
};
const moved = await prepareRepository(repo, local);
console.log(repo, "· develop predeterminada · PRs migrados", moved);
