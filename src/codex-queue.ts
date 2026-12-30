// Stable SSH command for installed workstation agents.
import { runQueue } from "./review/codex-queue";

if (import.meta.main) await runQueue();
