import { githubCli } from "./github";
import { prepareRepository, register } from "./onboard";

const repo = register(Bun.argv[2] || "");
const moved = await prepareRepository(repo, githubCli(repo));
console.log(repo, "· develop predeterminada · PRs migrados", moved);
