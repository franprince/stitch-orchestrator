import { main } from "../src/review/tools/fallback";

if (import.meta.main) await main();

export * from "../src/review/tools/fallback";
