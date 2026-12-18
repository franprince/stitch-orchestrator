# Stitch Orchestrator

Worker Bun para franprince. Una réplica, SQLite en DATA_DIR, con estado público en https://stitch.franprince.dev y /health (puerto 3180, solo lectura). Cada dos minutos comprueba un lote o busca trabajo. Procesa PRs abiertos no draft de ramas stitch/ del mismo repo hacia develop. No cambia la base de PRs anteriores.

## Operación

- Ejecutar bun install --frozen-lockfile, bun test y bun start. Con ENABLED_REPOS vacío o sin GITHUB_TOKEN el servicio permanece en pausa. Usar bun run status para ver los lotes. No ejecutar dos workers sobre el mismo conjunto de repos.
- Configurar ENABLED_REPOS como lista separada por comas sin espacios. BATCH_REPOS selecciona los que tienen CI para develop. RELEASE_REPOS habilita la publicación por separado. Nihongo requiere Verify de GitHub Actions. Asaichi requiere cuatro checks. Spoty requiere verify. Brave requiere Koma tests. En los cuatro proyectos se omiten los jobs de PR para ramas stitch/.
- Usar un token fine-grained limitado a los proyectos autorizados con Contents y Pull requests de lectura y escritura, Actions y Metadata de lectura. No habilitar administración ni permisos de workflows. El worker no crea ni modifica workflows. Mantener los tokens fuera del control de versiones.
- Por repo configurar el prefijo en mayúsculas sustituyendo guiones por guiones bajos, seguido de _ROUTINE_ID y _ROUTINE_TOKEN. Las Routines de Claude reciben mode=batch, id, repository, base, base_sha, items con pr y head_sha, attempt y previous_pr si corresponde. Devuelven una rama claude/stitch-<id> con un solo commit sobre base_sha. Asunto Stitch-Result: <id> ok o blocked y trailer Claude-Session. La comprobación del trailer es de correlación, no una firma.
- Lotes de dos PRs sin archivos compartidos. Un PR puede ir solo tras una hora. Se excluyen rutas sensibles según la lista de src/worker.ts. El resultado debe tocar el mismo conjunto de archivos salvo la excepción verificada de un test equivalente descrita abajo. Claude revisa y corrige, el CI ejecuta los tests. Un fallo del check esperado admite una reconstrucción. Hasta seis lotes iniciales por ventana móvil de 24 horas, contando también los reintentos ya iniciados. El último lote puede requerir un intento adicional.
- Solo se integra en develop con SHA comprobado, check requerido exitoso, estado clean y sin revisiones que pidan cambios. Se vuelven a comprobar las fuentes antes del squash y antes de cerrar cada PR original. GitHub no ofrece una transacción atómica para esas operaciones. Un lote hold requiere inspección. Un PR de integración pendiente bloquea nuevos lotes del mismo repo. Los PRs reemplazados se conservan para diagnóstico.
- La CLI bun run sync y bun run review conserva el piloto individual sin escritura de ramas. No usar simultáneamente con el worker.

## Releases de producción

El worker consulta la hora de Buenos Aires cada dos minutos. Desde las 23:00 hasta antes de medianoche intenta encolar una release por día y repo, con identificador persistente nightly-AAAA-MM-DD. Sin cambios nuevos la omite. No duplica releases en curso ni reemplaza un PR de release abierto.

En la terminal del contenedor stitch-worker en Dokploy, dentro de /app, podés adelantar una release con una versión única.

```sh
bun run release nihongo-renshuu manual-20261217-1
bun run status
```

El comando agrega una solicitud a la misma SQLite que usa el proceso activo. Ejecutarlo en otro equipo no activa el worker remoto. No evita los checks. Para pausar publicaciones configurar RELEASE_REPOS vacío y redesplegar.

El worker crea release/VERSION desde el SHA de develop. Si hay commits exclusivos de main los incorpora en esa rama antes de abrir el PR contra main. Exige un workflow de PR de esa rama y SHA, jobs esperados exitosos, merge limpio, sin cambios solicitados ni movimiento de las ramas. Conserva la historia mediante merge commit. Esta política aplica al worker, no a terceros.

Después del merge correlaciona el SHA con los workflows de main. Nihongo requiere CI, Release y un deployment Production exitoso de Vercel, incluyendo el commit de semantic-release si lo hay. Asaichi requiere Store checks y Post-deploy smoke. Los resultados aparecen en los logs de Dokploy y bun run status. A las tres horas del inicio pasa a blocked si no se confirmó. No hay rollback automático. Ante fallo inspeccionar el PR, los logs y el deploy antes de resolverlo. Spoty exige verify y Production health con la huella del build. Brave exige Koma tests y Publish Koma con el ZIP y su checksum.

## Stitch Loop opcional

Configurar STITCH_ACCESS_TOKEN OAuth de Google y el ID de workspace por repo con sufijo _STITCH_WORKSPACE. El token requiere cloud-platform y renovación externa. El servicio busca tareas por URL de PR y publica un contexto de integración con identificadores y enlaces, sin diffs. No cambia el nivel de autonomía de Google. Revisar la tabla feedback ante fallos de entrega. No se reintentan automáticamente envíos ambiguos.

https://stitch.google.com/loop/docs/api-reference

## Panel privado

https://stitch.franprince.dev/dashboard usa OAuth de GitHub sin solicitar permisos sobre repositorios. Registrar https://stitch.franprince.dev/dashboard/callback y configurar GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET y DASHBOARD_OWNER_ID con el ID numérico de GitHub del único usuario admitido. La aplicación comprueba el ID y descarta el token de acceso. El reinicio invalida las sesiones. La cookie es privada, Secure y HttpOnly y vence a las 12 horas. Los POST validan el origen exacto y las acciones requieren CSRF de sesión.

El panel importa PRs stitch/ de GitHub al iniciar y cada cinco minutos, incluidos los dirigidos a main que no procesa el worker. Cada tarjeta filtra la lista. Las métricas se superponen y la definición de cada una se puede consultar en el panel. Las revisiones fuera del orquestador que no quedan registradas en GitHub no son observables. La acción Crear release usa RELEASE_REPOS y la misma cola de producción que la CLI.

### Cómo leer el flujo

- En **Resumen**, seguí las líneas desde los PRs originales hasta la revisión de Claude, el PR de integración y el squash en `develop`. Cada fila representa un intento. Abrí la fila para ver los commits, el modelo elegido cuando está registrado, la causa de una pausa o el vínculo al reintento. Los números de PR abren GitHub.
- En **Sin lote** aparecen los PRs abiertos sin un lote para su SHA actual. La lista incluye borradores y destinos fuera del flujo automático. En **Pull requests**, la columna Agrupación indica el otro PR y el PR de integración. Tocá una métrica para filtrar. Las curvas agrupan los PRs actuales por su última actualización durante 14 días en Buenos Aires.
- En **Releases** se ven la última solicitud y el historial de hasta 12 solicitudes por proyecto. La publicación de `develop` a `main` tiene su propio PR y sus propios controles.
- El panel consulta la copia local cada minuto mediante `GET /dashboard/data`, con la misma sesión privada. El indicador del worker permite comprobar por separado la hora del último ciclo y la última sincronización de GitHub de cada proyecto.

Para probar la interfaz en [localhost](http://127.0.0.1:3181/dashboard), ejecutá `bun run preview`. Usa datos de ejemplo en memoria, sin OAuth, sin consultas a GitHub y sin iniciar el worker. Las releases se simulan hasta que se cierra el proceso. La demo queda fuera de la imagen de producción.

## Modelo de revisión por lote

El worker clasifica localmente los lotes elegibles, sin enviar diffs a otra API. Usa Sonnet 5.5 por defecto. Selecciona Opus 5.5 si el lote suma al menos 400 líneas agregadas y eliminadas u 8 archivos, hay un conflicto informado por GitHub, un archivo eliminado o sin parche, cambios en el helper, background de la extensión o rutas de estado compartido definidas en src/review-model.ts. La reconstrucción tras fallo de CI usa Opus. No cambia los filtros de elegibilidad ni el piloto individual.

Cada repo usa su rutina original _ROUTINE_ID y _ROUTINE_TOKEN para Sonnet y una segunda rutina _OPUS_ROUTINE_ID y _OPUS_ROUTINE_TOKEN para Opus. Ambas deben tener el mismo protocolo de lote y estar limitadas al repo correspondiente. El modelo se fija en Claude Code. Si falta el par seleccionado no se envía la revisión a otro modelo. El campo review de cada nuevo lote registra la selección y los motivos, reflejados en los logs y el PR de integración. No acredita el modelo ejecutado si se cambia la configuración externa.

## Tests ya presentes en develop

El lote cbce499 de Nihongo reunió los PRs #243 y #254. Claude entregó 15 de los 16 archivos previstos porque develop ya contenía el mismo ajuste de limpieza de theme-context.test.tsx. La función local se llamaba resetThemeDomState en el PR y resetThemeTestDom en develop. La validación anterior contaba archivos y pausaba el lote.

El worker ahora compara los commits exactos del PR y de develop cuando el único problema del resultado es un archivo omitido. Se admite un solo archivo .test.ts o .test.tsx de hasta 128 KiB, regular, sin permiso de ejecución y perteneciente a un único PR con más cambios. No se aceptan árboles Git truncados. Hay dos comprobaciones posibles.

- **identical** significa que ambas versiones tienen el mismo identificador de blob Git.
- **reset-rename** exige que el archivo completo coincida byte por byte después de normalizar únicamente el nombre de una función local resetX sin parámetros y sus referencias en las llamadas consecutivas a beforeEach y afterEach importadas de bun:test. Se verifica la sintaxis con TypeScript sin ejecutar código del PR. Cambios en aserciones, cuerpo, comentarios o cualquier otro uso del nombre impiden la excepción.

La prueba queda en SQLite con ruta, hashes y criterio. El PR de integración y los logs registran el criterio. Con la base vigente se continúa al CI sin pedir otra revisión. Si develop avanzó antes de abrir el PR de integración y se mantienen los SHA de origen y ambos blobs, el primer intento puede volver a la cola una sola vez, respetando el cupo de Claude. La sesión, el estado de los PRs, el CI obligatorio y los controles de merge siguen vigentes.

Para verificar esta regla ejecutar `bun --no-env-file test src/equivalence.test.ts src/recovery.test.ts`. Si el lote queda en pausa, inspeccionar el archivo y ambos commits. Nunca asumir equivalencia solo por el mensaje de Claude.

### Recuperación manual excepcional

Si un lote sin PR de integración se pausó solo por un test omitido, comparar manualmente el archivo completo del PR con el de develop. Tras confirmar equivalencia se puede configurar RECHECK_BATCH con cuatro campos separados por dos puntos en orden de ID completo del lote, ruta del test, SHA del blob de origen y SHA del blob equivalente en la base. El worker confirma sesión, resultado, rutas, PRs y ambos blobs. Solo admite un test .test.ts o .test.tsx y el PR debe incluir otros cambios. La autorización se guarda en SQLite al pasar a En cola. Retirar la variable tras esa transición. El worker prepara una revisión nueva al quedar cupo, valida la base actual y mantiene el CI habitual.
