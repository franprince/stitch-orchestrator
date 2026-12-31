#!/usr/bin/env bash
# Two offline services, a live reservation and a replacement on the same test volume.
set -euo pipefail
image="${WORKER_IMAGE:-stitch-orchestrator:smoke}"
worker=""
maintainer=""
volume=$(docker volume create)
cleanup() {
  if [[ -n "$worker" ]]; then docker rm -f "$worker" >/dev/null; fi
  if [[ -n "$maintainer" ]]; then docker rm -f "$maintainer" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT
# Placeholder values let the service exercise real role and socket initialization.
# No host credentials, outbound network or published ports.
start_service() {
  docker run -d --network none -e GITHUB_TOKEN=offline -e STITCH_ACCESS_TOKEN=offline \
    -e GITHUB_CLIENT_ID=offline -e GITHUB_CLIENT_SECRET=offline -e DASHBOARD_OWNER_ID=42 \
    -e "STITCH_WORKER_ROLE=$1" "${@:2}" "$image"
}
wait_ready() {
  docker exec "$1" bun -e '
    for(let i=0;i<100;i++) {
      const response=await fetch("http://localhost:3180/health").catch(()=>null);
      if(response?.ok && (await response.json()).state==="active") process.exit(0);
      await Bun.sleep(100);
    }
    throw Error("Not ready");
  ' || { docker logs "$1"; return 1; }
}
start_worker() {
  worker=$(start_service projects -v "$volume:/var/lib/stitch" -e STITCH_DEFERRED_UPDATES=1)
  wait_ready "$worker"
}
command_worker() {
  docker exec -u bun "$worker" bun --no-env-file src/worker-rollout.ts "$@"
}
maintainer=$(start_service maintainer)
wait_ready "$maintainer"
started=$(docker inspect -f '{{.State.StartedAt}}' "$maintainer")
start_worker
for service in "$worker" "$maintainer"; do
  docker exec "$service" bun -e '
    import {Database} from "bun:sqlite";
    import {controlProject} from "./src/project-profiles";
    const db=new Database(process.env.DATA_DIR+"/queue.sqlite");
    const rows=db.query("SELECT repo FROM project_registry").all();
    if(process.env.STITCH_WORKER_ROLE==="maintainer"
       ? rows.length!==1 || rows[0].repo!==controlProject
       : rows.length) throw Error("Unexpected import");
  '
done
head=$(printf 'a%.0s' {1..40})
live=$(printf 'b%.0s' {1..40})
token=$(printf 'c%.0s' {1..32})
test "$(command_worker stage "$head" "$live" 3)" = staged
docker exec "$worker" bun -e '
  import {Database} from "bun:sqlite";
  const db=new Database(process.env.DATA_DIR+"/queue.sqlite");
  db.run("CREATE TABLE IF NOT EXISTS pc_group_claims(repo TEXT PRIMARY KEY,token TEXT UNIQUE,expires INTEGER)");
  db.run("INSERT INTO pc_group_claims VALUES(?,?,?)",["test","active",Date.now()+60000]);
'
test "$(command_worker lock "$head" "$token")" = busy
docker exec "$worker" bun -e '
  import {Database} from "bun:sqlite";
  new Database(process.env.DATA_DIR+"/queue.sqlite").run("DELETE FROM pc_group_claims");
'
test "$(command_worker lock "$head" "$token")" = locked
docker stop -t 20 "$worker" >/dev/null
test "$(docker inspect -f '{{.State.ExitCode}}' "$worker")" = 0
docker rm "$worker" >/dev/null
worker=""
start_worker
test "$(command_worker check "$head" "$token")" = confirmed
docker exec "$worker" bun src/pc-queue.ts managed | grep -F '"unavailable":true'
docker exec "$worker" bun src/pc-queue.ts snapshot | grep -F '"unavailable":true'
docker exec "$worker" bun -e '
  const res=await fetch("http://localhost:3180/dashboard/worker",{method:"POST"});
  if(res.status!==503) throw Error("Expected maintenance lock");
'
test "$(command_worker done "$head" "$token")" = done
docker exec "$worker" bun src/pc-queue.ts managed | grep -F '"projects":'
docker exec "$worker" bun src/pc-queue.ts snapshot | grep -F '"requests":'
wait_ready "$worker"
test "$started" = "$(docker inspect -f '{{.State.StartedAt}}' "$maintainer")"
docker logs "$worker" | grep -F 'Worker tick complete'
echo "Verified independent maintainer, idle reservation, restart and resumption"
