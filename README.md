# Stitch Orchestrator

Worker Bun para franprince. Una réplica, SQLite en DATA_DIR, sin servidor HTTP en producción. Cada dos minutos comprueba un lote o busca trabajo. Procesa PRs abiertos no draft de ramas stitch/ del mismo repo hacia develop. No cambia la base de PRs anteriores.

## Operación

- Ejecutar bun test y bun start. Con ENABLED_REPOS vacío o sin GITHUB_TOKEN el servicio permanece en pausa. Usar bun run status para ver los lotes. No ejecutar dos workers sobre el mismo conjunto de repos.
- Configurar ENABLED_REPOS como lista separada por comas sin espacios. Habilitar solo repos con CI en PRs hacia develop. Nihongo requiere Verify de GitHub Actions. Asaichi requiere cuatro checks. Spoty requiere verify. Brave queda excluido hasta disponer de checks.
- Usar un token fine-grained exclusivo de los cuatro repos con Contents y Pull requests de lectura y escritura, Checks de lectura y Metadata. No habilitar administración ni permisos de workflows. El worker no crea ni modifica workflows. Mantener los tokens fuera del control de versiones.
- Por repo configurar el prefijo en mayúsculas sustituyendo guiones por guiones bajos, seguido de _ROUTINE_ID y _ROUTINE_TOKEN. Las Routines de Claude reciben mode=batch, id, repository, base, base_sha, items con pr y head_sha, attempt y previous_pr si corresponde. Devuelven una rama claude/stitch-<id> con un solo commit sobre base_sha. Asunto Stitch-Result: <id> ok o blocked y trailer Claude-Session. La comprobación del trailer es de correlación, no una firma.
- Lotes de dos PRs sin archivos compartidos. Un PR puede ir solo tras una hora. Se excluyen rutas sensibles según la lista de src/worker.ts. El resultado debe tocar el mismo conjunto de archivos. Claude revisa y corrige, el CI ejecuta los tests. Un fallo del check esperado admite una reconstrucción. Hasta seis lotes iniciales por ventana móvil de 24 horas, contando también los reintentos ya iniciados. El último lote puede requerir un intento adicional.
- Solo se integra en develop con SHA comprobado, check requerido exitoso, estado clean y sin revisiones que pidan cambios. Se vuelven a comprobar las fuentes antes del squash y antes de cerrar cada PR original. GitHub no ofrece una transacción atómica para esas operaciones. Un lote hold requiere inspección. Un PR de integración pendiente bloquea nuevos lotes del mismo repo. Los PRs reemplazados se conservan para diagnóstico.
- Para producción ejecutar bun run release REPO VERSION con la credencial configurada. Crea release/VERSION exactamente desde develop y abre un PR hacia main. Nunca integra en main. Sincronizar main en develop antes si falta historial. Esta política solo gobierna al worker. Configurar rulesets adicionales para otros autores.
- La CLI bun run sync y bun run review conserva el piloto individual sin escritura de ramas. No usar simultáneamente con el worker.

## Stitch Loop opcional

Configurar STITCH_ACCESS_TOKEN OAuth de Google y el ID de workspace por repo con sufijo _STITCH_WORKSPACE. El token requiere cloud-platform y renovación externa. El servicio busca tareas por URL de PR y publica un contexto de integración con identificadores y enlaces, sin diffs. No cambia el nivel de autonomía de Google. Revisar la tabla feedback ante fallos de entrega. No se reintentan automáticamente envíos ambiguos.

https://stitch.google.com/loop/docs/api-reference
