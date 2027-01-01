#!/usr/bin/env bash
# Run from the repo root after building both images. No host ports, credentials or external network.
set -euo pipefail
network="stitch-smoke-$$-$RANDOM"
worker=""
ui=""
cleanup() {
  if [[ -n "$ui" ]]; then docker rm -f "$ui" >/dev/null; fi
  if [[ -n "$worker" ]]; then docker rm -f "$worker" >/dev/null; fi
  docker network rm "$network" >/dev/null
}
docker network create --internal "$network" >/dev/null
trap cleanup EXIT
worker=$(docker create --network "$network" --network-alias worker \
  "${WORKER_IMAGE:-stitch-orchestrator:smoke}" bun --no-env-file src/dashboard-smoke.ts)
docker cp tools/dashboard-smoke.ts "$worker:/app/src/dashboard-smoke.ts"
docker start "$worker" >/dev/null
started=$(docker inspect -f '{{.State.StartedAt}}' "$worker")

start_ui() {
  ui=$(docker run -d --network "$network" --network-alias ui --read-only --cap-drop ALL \
    --security-opt no-new-privileges -e STITCH_WORKER_ORIGIN=http://worker:3180 "${UI_IMAGE:-stitch-ui:smoke}")
  docker exec "$ui" sh -ec 'test ! -e /app/src/worker.ts && test ! -e /app/src/queue.ts && test ! -e /app/src/service.ts'
}

# Check the actual JSON or its authenticated HTML rendering using the same session each time.
check_state() {
  docker exec -e TARGET="$1" -e EXPECTED="$2" "$worker" bun -e '
    const {TARGET,EXPECTED} = process.env;
    for(let i=0;i<60;i++){
      const response = await fetch(TARGET,{headers:{cookie:"__Host-stitch="+"a".repeat(64)},signal:AbortSignal.timeout(1500)}).catch(()=>null);
      if(response?.ok) {
        const text=await response.text();
        const standalone = TARGET.startsWith("http://ui:");
        if(standalone && response.headers.get("X-Stitch-UI")!=="standalone") throw Error("Wrong renderer");
        const data=JSON.parse(standalone ? text.match(/<script id="dashboard-data" type="application\/json">([\s\S]*?)<\/script>/)[1] : text);
        if(data.csrf!=="b".repeat(64) || data.quota.used!==1) throw Error("Lost session or quota changed");
        if([...(data.projectMap?.items ?? []), ...(data.batchResults?.items ?? [])].some(b=>b.id==="smoke" && b.state===EXPECTED)) process.exit(0);
      }
      await Bun.sleep(100);
    }
    throw Error("Expected "+EXPECTED+" on "+TARGET);
  ' || { docker logs "$worker"; if [[ -n "$ui" ]]; then docker logs "$ui"; fi; return 1; }
  echo "$1 observed $2"
}

start_ui
check_state http://ui:3181/dashboard merging
docker exec "$ui" bun -e '
  for (const path of ["/health","/assets/inter.woff2","/assets/observatory.png","/dashboard"]) {
    const r=await fetch("http://127.0.0.1:3181"+path);
    if(!r.ok || !(await r.arrayBuffer()).byteLength) throw Error(path);
  }'
docker rm -f "$ui" >/dev/null
ui=""
docker exec "$worker" touch /tmp/merged
check_state http://localhost:3180/dashboard/data closing
# Inject an unhealthy replacement and let the actual rollout controller restore the UI.
ui=$(python3 -IB tools/pc-ci/smoke_ui.py "$worker" "$network" "${UI_IMAGE:-stitch-ui:smoke}")
check_state http://ui:3181/dashboard closing
docker exec "$worker" touch /tmp/close
check_state http://ui:3181/dashboard done
test "$started" = "$(docker inspect -f '{{.State.StartedAt}}' "$worker")"
docker logs "$worker" | grep -F 'Batch complete with one reservation and one close'
