// Owner PC acknowledgement after verifying billing and the disconnect
// annotations. Only the regular worker may update or merge the release PR.
import { disconnectRequest } from "./pc-queue";
import { openDatabase } from "./queue";
import { Releases } from "./releases";

if (import.meta.main) {
  const [hosted, pc] = process.argv.slice(2).map(Number);
  const db = openDatabase((process.env.DATA_DIR ?? "./data") + "/queue.sqlite", {
    create: false,
    readwrite: true,
  });
  try {
    const q = disconnectRequest(
      db,
      (process.env.ENABLED_REPOS ?? "").split(","),
      (process.env.RELEASE_REPOS ?? "").split(","),
    );
    // Reserve stdout for the JSON acknowledgement read by the PC.
    console.log = console.error;
    const accepted =
      q?.run === hosted &&
      q.disconnectRun === pc &&
      (await new Releases(db).recoverRunner(hosted, pc));
    process.stdout.write(JSON.stringify(accepted));
  } finally {
    db.close();
  }
}
