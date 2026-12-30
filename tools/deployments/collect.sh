#!/bin/sh
# Host only. Never give the application a Docker socket or a Dokploy API key.
set -eu
one_container() {
  ids=$(docker ps -q --filter "label=com.docker.swarm.service.name=$1")
  case "$ids" in ''|*[!a-f0-9]*) exit 1 ;; esac
  printf '%s' "$ids"
}
db=$(one_container dokploy-postgres)
worker=$(one_container "${WORKER_SERVICE:?}")
snapshot=$(docker exec -i -u postgres \
  -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=3000" \
  "$db" psql -X -qAt -U dokploy -d dokploy -v ON_ERROR_STOP=1 \
  -v worker="${STITCH_APP:?}" -v targets="${DEPLOYMENT_TARGETS:?}" <<'SQL'
SELECT json_build_object(
  'observedAt', floor(extract(epoch from now()) * 1000)::bigint,
  'apps', json_agg(json_build_object(
    'repo', a.repository, 'automatic', a."autoDeploy", 'branch', a.branch,
    'status', d.status, 'createdAt', d."createdAt"
  ))
)
FROM jsonb_each_text(:'targets'::jsonb) target(repository, id)
JOIN public.application a ON a."applicationId"=target.id
  AND target.repository = a.owner || '/' || a.repository
  AND (
    a."sourceType"='github' OR (
      target.id=:'worker' AND a."sourceType"='docker'
      AND a.branch='develop' AND a."autoDeploy" IS FALSE
      AND split_part(a."dockerImage",'@',1) = 'ghcr.io/' || target.repository
      AND a."dockerImage" ~ '^[^@]+@sha256:[0-9a-f]{64}$'
    )
  )
LEFT JOIN LATERAL (
  SELECT status,"createdAt" FROM public.deployment
  WHERE "applicationId"=a."applicationId"
  ORDER BY "createdAt" DESC FETCH FIRST 1 ROW WITH TIES
) d ON true;
SQL
)
test -n "$snapshot"
test "${#snapshot}" -le 4096
printf '%s\n' "$snapshot" | docker exec -i -u bun "$worker" sh -eu -c '
  umask 077
  cd /var/lib/stitch
  tmp=$(mktemp .deployments.XXXXXXXX)
  cat > "$tmp"
  mv -fT "$tmp" deployments.json
'
