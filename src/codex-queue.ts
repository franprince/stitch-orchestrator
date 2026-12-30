// Stable SSH command for installed workstation agents.
import { runQueue } from "./review/workstation";

if (import.meta.main) await runQueue();
