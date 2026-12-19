import { register, prepareRepository } from "./onboard";
import { githubCli } from "./github";

const repo = register(Bun.argv[2] || "");
const moved = await prepareRepository(repo, githubCli(repo));
console.log(repo, "· develop predeterminada · PRs migrados", moved);
