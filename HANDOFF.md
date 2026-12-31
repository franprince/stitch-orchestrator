# Handoff · 22 de diciembre de 2026

## Automatización de Loops

La [guía de operación](README.md#inicio-automático-de-loops) y la [especificación](specs/2026-12-22-loops-to-great/spec.md) describen el ciclo hasta Great. La primera ejecución elimina las exclusiones Manual y conserva las pausas. Las apps importadas con acceso a GitHub y base `develop` pueden integrar PRs verificados de Loop.

Antes del despliegue manual desde `develop`, conservá una copia del volumen SQLite. Comprobá los permisos de cada workspace y de GitHub. En el panel revisá las pausas, el cupo compartido, la antigüedad de las lecturas y los motivos de espera. Un envío sin confirmar requiere comprobar el estado remoto antes de repetir una acción. Para revertir, pausá el worker antes de volver a la imagen anterior. Conservá los recibos de operaciones ya enviadas.

La prueba local con `bun --no-env-file test src/loop-cycle.test.ts src/loops.test.ts src/loop-apps.test.ts src/api-quotas.test.ts` usa SQLite aislado y respuestas simuladas.

## Imágenes GHCR con atestación para Dokploy · 18 de diciembre

- `Dockerfile` fija `oven/bun:1.4.5` por digest SHA-256 inmutable y define un `HEALTHCHECK` con `bun` contra `http://127.0.0.1:3180/health` para que Docker y Dokploy detecten ciclos detenidos del worker.
- `.github/workflows/container-release.yml` ejecuta el job `verify` (permisos de solo lectura `contents: read`) en cada PR y push a `develop`: corre `bun --no-env-file test`, construye el contenedor y ejecuta un smoke check con `DATA_DIR` temporal y **sin secretos de producción**, comprobando que no haya errores de archivos faltantes (`src/release-template.md`, `src/ui/*`), que `/health` devuelva HTTP `503` con `{"healthy":false,"state":"unconfigured","updated":null}`, y que `/`, `/assets/observatory.png` y `/assets/inter.woff2` devuelvan HTTP `200`.
- En pushes a `develop`, `verify` guarda la imagen probada como artefacto por un día. El job `publish` comprueba el ID de la imagen antes de subirla. Este job (único job con `packages: write`, `id-token: write` y `attestations: write`) publica `ghcr.io/franprince/stitch-orchestrator` con el tag del SHA del commit y `develop`, adjunta la atestación SLSA con `actions/attest-build-provenance`, escribe el digest y las sumas SHA-256 en el resumen del workflow y sube un artefacto `container-checksums-<run_id>-<run_attempt>`.

### Verificación local de contenedor

```sh
bun install --frozen-lockfile --ignore-scripts && bun --no-env-file test
docker build -t stitch-orchestrator:smoke .
SMOKE_DATA_DIR="$(mktemp -d)" && chmod 0777 "$SMOKE_DATA_DIR"
docker run -d --name stitch-orchestrator-smoke -p 127.0.0.1:3180:3180 \
  -v "$SMOKE_DATA_DIR:/tmp/stitch-smoke" -e DATA_DIR=/tmp/stitch-smoke \
  stitch-orchestrator:smoke
docker logs stitch-orchestrator-smoke
curl -i http://127.0.0.1:3180/health
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/assets/observatory.png
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/assets/inter.woff2
docker rm -f stitch-orchestrator-smoke && rm -rf "$SMOKE_DATA_DIR"
```

### Procedimiento propuesto de despliegue manual en Dokploy desde GHCR

Los pasos administrativos en Dokploy quedan como propuesta manual para el mantenedor (mantener **auto deploy apagado**):

1. Tras integrar en `develop`, esperar a que `Container release` finalice en verde y obtener el digest `sha256:...` (o tag de commit SHA) desde el resumen del workflow o el artefacto de checksums.
2. Verificar la atestación SLSA antes de desplegar:

   ```sh
   gh attestation verify "oci://ghcr.io/franprince/stitch-orchestrator@sha256:<DIGEST>" --owner franprince
   ```
3. _(Configuración administrativa única en Dokploy)_: Configurar el origen de `stitch-worker` como imagen Docker desde `ghcr.io/franprince/stitch-orchestrator` (usando un token de solo lectura `read:packages` si el paquete GHCR es privado).
4. Actualizar la referencia de imagen de `stitch-worker` en Dokploy al tag del SHA verificado o al digest inmutable `@sha256:<DIGEST>` y ejecutar el despliegue manual.
5. Preservar en cada actualización las variables de entorno existentes, una sola réplica, el puerto interno `3180` y el volumen persistente `/var/lib/stitch` (`queue.sqlite`). Confirmar luego el `HEALTHCHECK` en verde, `Worker tick complete` en logs y HTTPS en `https://stitch.franprince.dev`.

## Rama predeterminada y protección de develop · 18 de diciembre

- `develop` es tanto la rama predeterminada de `franprince/stitch-orchestrator` como la rama de despliegue manual de `stitch-worker` en Dokploy. Todo cambio al orquestador se integra en `develop` mediante pull request antes de desplegar manualmente en Dokploy, manteniendo `Auto deploy` apagado, las variables existentes y el volumen `/var/lib/stitch`.
- No habilitar auto-merge en `franprince/stitch-orchestrator` ni otorgar permisos `Administration` o `Workflows` al token fine-grained del VPS. No se implementa promoción `develop` → `main` para el propio orquestador.
- Los pasos administrativos para alinear GitHub con `develop` (cambiar `default_branch` de `codex/stitch-queue` a `develop`, confirmar cero dependencias y retirar `codex/stitch-queue`, y activar el Repository Ruleset `Protect develop` sobre `~DEFAULT_BRANCH` con los checks obligatorios `Verify` y `Build and smoke test container`, excluyendo `Publish attested GHCR image` porque solo corre en `push` a `develop`) se ejecutan fuera del VPS mediante `bun run protect:develop` (`tools/protect-develop.ts`, por defecto en modo auditoría/dry-run y con `--apply` / `--delete-legacy-branch` para converger) o con el procedimiento manual de respaldo en `docs/develop-branch-protection-proposal.md`.

## Reevaluar PRs manuales

En **Pull requests → Sin integrar → Manuales** podés elegir **Reevaluar con Astra** o **Desbloquear en lote**. En la demo, Nihongo #272 tiene una revisión inconclusa, Spoty #287 requiere inspección de datos y Nihongo #271 conserva la protección de scripts. Ver [Reevaluar PRs manuales](README.md#reevaluar-prs-manuales).

El POST privado `/dashboard/resolve` con `action=reevaluate` exige consentimiento de facturación. En `review_requests.astraBatch`, una cadena vacía identifica una inspección sin lote previo y NULL conserva la revisión habitual. Para probar con servicios simulados, ejecutá `bun --no-env-file test src/block-resolution.test.ts src/cloud-review.test.ts src/unblock.test.ts`.

## Desbloqueo en lote desde el panel

En **Resumen** y **Pull requests**, **Desbloquear en lote** prioriza los conflictos con `develop`. Permite aprobar varias propuestas y elegir por PR entre resolución con Astra y Opus o cierre explícito de un bloqueo de revisión. Los descartados se conservan en **Cerrados** y en el historial de lotes. Ver [Desbloquear en lote](README.md#desbloquear-en-lote).

El cliente usa los POST privados existentes en serie con el CSRF de cada respuesta. Solo repite consultas de estado. El cierre del diálogo detiene los envíos pendientes. Probar con `bun --no-env-file test src/unblock.test.ts src/block-resolution.test.ts src/dashboard.test.ts` o `bun run preview`. En la demo, Brave #216 tiene conflicto y bloqueo de revisión, y #217 y Spoty #286 permiten probar la corrección y el cierre.

## Resolución de conflictos desde el panel

En **Pull requests → Con conflictos**, **Resolver conflictos** permite elegir Haiku, Opus, Sonnet, Astra, Luna, Terra o Fable. La versión se resuelve al pedir la propuesta. Configurá `ANTHROPIC_API_KEY` y `OPENAI_API_KEY` en el servidor para habilitar ambos proveedores. La imagen incluye Git para combinar archivos sin ejecutar código del PR. Ver [Resolver conflictos con develop](README.md#resolver-conflictos-con-develop).

El POST privado `/dashboard/conflicts` separa la propuesta de la confirmación de escritura sobre `stitch/`. Si cambia la base o la punta, pedí una propuesta nueva. No se reenvían escrituras inciertas. El orquestador sigue fuera de los lotes y las releases. Para probar sin enviar código a proveedores, ejecutá `bun --no-env-file test src/conflict-model.test.ts src/conflict-merge.test.ts src/dashboard.test.ts` o usá #207 de `bun run preview`.

## Merge de lotes individuales

Los cambios de CI para `develop` son Nihongo #290, Spoty #292, Asaichi #333 y Brave #229. El worker detecta el workflow por el SHA de la base. Si admite `stitch-ci`, valida el árbol que se integraría y usa el PR original. Solo agrega un commit cuando necesita aplicar ajustes. Los lotes múltiples y los PRs de integración ya abiertos conservan su flujo.

En el panel, **PR original** identifica esta ruta. Si hay una corrección, el detalle enlaza el nuevo SHA. En SQLite, `direct` conserva el resultado de Claude, la rama, el árbol y los datos de la solicitud de CI. Dejá al worker gestionar la etiqueta y los reintentos. Para probar sin publicar, ejecutá `bun --no-env-file test src/original-pr.test.ts`.

## Procesamiento de PRs

En **Resumen** y **Pull requests** los contadores separan PRs elegibles, en curso, bloqueados, manuales y cerrados. Para diagnosticar un PR, buscá su número con `#` y leé el motivo junto al estado de GitHub. Las decisiones del planificador sobre CI, solapamiento y plazo individual duran hasta el próximo ciclo del proyecto o cinco minutos. Las reglas de archivos y tamaño se comparten con la sincronización. El panel no necesita nuevas llamadas a GitHub.

En Nihongo #270 el falso positivo era el componente de resultados `src/components/game/session-summary-card.tsx`. Solo se admite esa ruta adicional en ese proyecto. Para verificar ambos cambios, ejecutá `bun --no-env-file test src/processing.test.ts src/auto-recovery.test.ts src/review-report.test.ts`.

## Concurrencia y tiempos de espera

**Worker** y **Loops → Configuración** comparten el formulario de límites. Una sola réplica puede avanzar hasta cuatro lotes en proyectos distintos. El límite de Loops se ajustó a cinco tareas en producción desde el panel. Se conservan los límites y pausas de SQLite. En los logs de Dokploy, `Worker tick complete` incluye `activeRepos`, `parallelBatches`, `busySeconds`, `idleSeconds` y `singleMinutes`. Los valores iniciales y rangos figuran en README.md. Para verificar los turnos, pausas, recuperaciones y guardado conjunto, ejecutá `bun --no-env-file test src/scheduling.test.ts src/auto-recovery.test.ts src/dashboard.test.ts src/loops.test.ts`.

## Mapa de lotes y revisiones repetidas

El mapa muestra cada PR en su último lote por proyecto. El detalle conserva todos los integrantes originales y el filtro **Reemplazado** permite consultar los intentos previos. Si Opus ya bloqueó un PR individual, la primera recuperación automática espera un cambio en el PR o en `develop`. **Nueva revisión** sigue disponible tras corregir la causa del bloqueo.

En Brave, los PRs #226, #227 y #228 modifican `helper/tests/test_downloads.py`, por eso se procesan por separado. Opus bloqueó esos PRs y los #231 a #234 por el nombre anterior del repo. Se verificó la identidad en GitHub y se corrigieron **Repository** e **Instructions** en las rutinas de Sonnet y Opus para usar `franprince/video-downloader-plugin`. Conservá `brave-video-downloader` en SQLite y las variables de entorno.

Se verificaron en Claude las ocho rutinas de integración de Brave, Asaichi, Spoty y Nihongo. Admiten de 1 a 15 PRs y contemplan `ci_fix.source_failures` desde el primer intento. El máximo configurado en el worker sigue en 5. Para comprobar el repositorio y las instrucciones sin enviar un lote, consultá [Verificar las rutinas de integración](README.md#verificar-las-rutinas-de-integración).

El 18 de diciembre Opus devolvió `ok` en las siete revisiones individuales de Brave tras corregir el nombre. Antes de repetir un pedido, revisá su último lote.

- El worker frenó #226, #227, #228 y #231 por `Inputs changed`. GitHub informaba `8b5c36f` como base de sus merges de prueba y Opus revisó `08c8191`.
- En [el CI de #232](https://github.com/franprince/video-downloader-plugin/actions/runs/50318610755) GitHub indicó un problema de facturación o límite de gasto. La corrección automática quedó bloqueada sin cambios de código. Con el repo público, el reintento de CI pasó. El panel mostraba una resolución con Astra en cola.
- [#233](https://github.com/franprince/video-downloader-plugin/pull/233) pasó CI y se integró en `develop` como `a0674c6`. Opus revisó #234 sobre esa base, pero GitHub todavía informaba `08c8191` para el merge de prueba y el worker frenó la integración.

## Conflictos y revisiones manuales

**Mergear** requiere una confirmación independiente del propietario por `POST /dashboard/orchestrator-merge`. El panel vuelve a comprobar en GitHub el resultado de Codex sobre el SHA exacto y las condiciones de merge de la rama `stitch/` hacia `develop`. Solo entonces solicita un merge con ese SHA. Una respuesta incierta requiere verificar el estado en la siguiente sincronización. No hay reintentos automáticos ni se habilita el repo en el worker. Probar con el PR simulado #206 de `bun run preview`.

En `stitch-orchestrator`, **Pedir a Codex** pasa por el POST autenticado `/dashboard/codex-review`. Se comprueba el PR y se reserva su número y SHA en `orchestrator_reviews` antes de publicar `@codex review`. Un recibo sin `comment_id` indica un envío en curso o sin confirmar. No reenviar automáticamente. La sincronización de GitHub recoge el resultado. Este flujo queda fuera de la cola de integración, del cupo de lotes y de las releases.

En Pull requests → Filtros → Estado del PR, **Con conflictos** refleja la última sincronización de GitHub. **Nueva revisión** da prioridad al SHA mostrado y permite compartir lote con PRs compatibles. La tabla `review_requests` guarda los pedidos por proyecto, número y SHA. El worker consume cada pedido en la transacción que registra el lote manual, antes de contactar a Claude. Los intentos previos se conservan. Ver Panel privado en README.md. La vista previa simula la cola sin enviar sesiones.

## Loops del panel · 18 de diciembre

Se verificó la creación de una tarea con el ID corto de una solución y se comprobó su asociación en Google. La prueba abrió el PR #1 a develop. Se iniciaron las otras 33 sugerencias del orquestador, una tarea por sugerencia. El inventario posterior confirmó 34 asociaciones distintas. No reenviar esas solicitudes. La selección de nuevas propuestas desde el panel es manual.

El filtro de las cuatro pestañas, las filas de Releases y las fechas de sincronización usan `prRepos`, la lista sin duplicados de `panel.scopes` que se consulta en GitHub. Con Loops habilitado, `stitch-orchestrator` aparece con merge manual y releases desactivadas. Mantenerlo fuera de ENABLED_REPOS, BATCH_REPOS y RELEASE_REPOS. La tabla loop_orders conserva los pedidos incluso si un envío quedó sin confirmar. Consultar Google antes de intervenir. El archivo de tareas es reversible y solo afecta al panel. Ver Loops del panel privado en README.md.

## Máximo de PRs por lote · 18 de diciembre

El valor inicial es 5. Se cambia desde Worker → Capacidad → Máximo de PRs por lote. El campo `batchSize` de `review_controls` admite de 1 a 15. Si falta en una instalación anterior, el worker toma 5 sin modificar el cupo ni las pausas. Verificar `batchSize` en el registro `Worker tick complete` de Dokploy. El mapa y las notas de release conservan todos los PRs de cada lote aunque después baje el máximo.

## Recuperación de lotes · 18 de diciembre

- La recuperación automática se aplica a los lotes históricos. En SQLite, `recovery` guarda el estado por PR dentro del lote original e `isolatedFrom` identifica su origen en el nuevo intento individual. En los lotes compartidos, cada PR encolado conserva su pedido y el origen de la recuperación en `items[].queuedReview`. No restablecer los jobs ni disparar sesiones manualmente. Ver en el panel la resolución y el enlace por PR.
- Se evaluaron los lotes de Nihongo bcea18b (#240 y #242) y 3f877f9 (#250) para revisión separada. El resultado anterior del #250 añadió un archivo fuera del alcance. Se mantiene la validación de archivos y se admite el componente de progreso de la práctica solo en Nihongo. Spoty #255 requiere inspección por database.ts y backup.ts.
- El despliegue usa la misma base persistente. Consultar en los logs de Dokploy las líneas Recovery, el consumo de cupo y los resultados del CI. Los controles globales y por proyecto mantienen sus pausas.

## Notas de release · 18 de diciembre

- Se actualizaron y verificaron las descripciones de los PRs nightly-2026-12-17 de Nihongo #275, Spoty #266, Asaichi #320 y Brave #225. Los resúmenes de esas cuatro publicaciones se redactaron en español. Las próximas se generan desde los metadatos de GitHub y conservan el idioma de origen. No se crean tags adicionales.

## Estado operativo actualizado · 17 de diciembre, noche

- Los PRs de release nocturnos y manuales usan src/release-template.md y src/release-notes.ts. La tabla release_notes guarda en SQLite el detalle de la comparación por SHA que se consulta al abrir una fila en Releases. La reconstrucción del historial al arrancar solo realiza lecturas en GitHub. Ver Notas de release en README.md.
- Los cuatro repos tienen develop como predeterminada en GitHub y como Base Branch explícita en Stitch Loop. Se verificó la regla en Context → Code y hay un archivo de política en Context → Files en cada espacio. Spoty #251–264 y Nihongo #260, #261, #263, #264, #266, #267 y #269–274 se redirigieron a develop sin cerrar PRs. La regla cubre todo PR de stitch/ del mismo repo hacia main y se reconcilia cada cinco minutos. La producción sigue en main mediante release/*.
- Brave cambió de nombre en GitHub a franprince/video-downloader-plugin. Se verificó la identidad por ID. Conservar brave-video-downloader en las variables, el panel y SQLite. La API y las rutinas reciben el nombre canónico.
- Dokploy tiene STITCH_ACCESS_TOKEN con clave de Google y los cuatro IDs de workspace. La API de Loop respondió con x-goog-api-key. El worker busca tareas por URL de PR y avisa tras integración en develop. Revisar en logs Stitch delivered y las tablas feedback y policies antes de reenviar un POST ambiguo. Astra usa OPENAI_API_KEY en el servidor cuando se autoriza una revisión por API. No copiar valores a los logs.
- El propietario pidió 100 sesiones de Claude cada 24 horas para la instalación en producción. El límite vigente está en SQLite, tabla review_controls. Cambiarlo desde Worker → Cupo de revisiones. Pausar reviews solo detiene sesiones nuevas. Pausa completa permite detener toda la automatización globalmente o por proyecto. La tabla pauses conserva los intervalos. El panel sigue operativo y se respetan las pausas individuales al reanudar globalmente. Ver en el panel el estado del worker, los turnos por repo y próxima disponibilidad. Los lotes antiguos cuentan hasta vencer. No realimentar manualmente el lote cbce499 ni reenviar la sesión. Los cambios de backend usan Opus. Spoty #255 y #260 incluyen persistencia y van a inspección tras la revisión.
- Para un nuevo proyecto revisar Alta de un proyecto en README.md. La CLI local puede completar el cambio de rama predeterminada con gh si el token del VPS carece de administración. La publicación en producción de repos nuevos queda fuera del alta automática hasta disponer de monitor.
- Se confirmó HTTPS y se verificaron en Google los avisos de integración de Nihongo #256 y #257. En cada despliegue comprobar una sola réplica, salud, el registro del cupo y las sincronizaciones. Las secciones siguientes son el historial previo.

## Pedido inicial

Completar la verificación HTTPS de stitch.franprince.dev y agregar un dashboard privado para PRs abiertos, revisados, rechazados y modificados, con release manual desde la misma cola que usa el proceso nocturno. No exponer secretos, nombres de repos privados ni acciones en la página pública. Actualizar este documento al entregar.

## Estado inicial antes del dashboard

- Repo privado franprince/stitch-orchestrator, clon local /home/fran/Documentos/repos/stitch-orchestrator. La rama predeterminada y de despliegue es develop. Último commit de la página de estado 5cef2ba. Se pidió despliegue y alta de dominio HTTPS, falta verificarlo. Hay 21 tests.
- En Dokploy, proyecto Stitch Orchestrator, app stitch-worker, una réplica, puerto interno 3180, volumen /var/lib/stitch, SQLite queue.sqlite. Auto deploy apagado. Preservar las variables existentes y el volumen en cada actualización. No imprimir valores de .env ni incluirlos en Docker o git. El token fine-grained vence el 17 de marzo de 2027. Se configuró para cinco repos, el worker solo procesa cuatro.
- El archivo src/service.ts ejecuta un ciclo cada dos minutos. src/worker.ts agrupa PRs stitch/ contra develop, recibe una rama claude/stitch-ID, valida sesión y archivos y exige CI antes del squash. src/releases.ts usa 23:00 de Argentina y crea release/* desde develop a main, exige CI, integra y monitorea el SHA de producción. El usuario aprobó la automatización. El comando bun run release REPO VERSION se ejecuta en el contenedor. La base local es independiente.
- BATCH_REPOS incluye solo nihongo-renshuu. RELEASE_REPOS incluye nihongo-renshuu y asaichi-coffee. Spoty tiene CI desactivado, Brave no tiene main ni CI, Asaichi solo valida PRs a main. No cambiar en bloque los PRs previos de Spoty sin autorización explícita. No debilitar las protecciones. No habilitar auto-merge del propio orquestador. Stitch Loop OAuth sigue opcional y sin credenciales.
- Piloto #255 cerrado por cambio de SHA original. El primer lote del VPS abrió #256 en Nihongo. Revisar estado en vivo. Los estados hold y failed no equivalen a rechazos. No inferir correcciones solo por el SHA del squash. La tabla jobs representa una vista parcial de candidatos y batches contiene JSON de los lotes. Consultar GitHub para tener recuentos fieles y aclarar el alcance temporal. No inventar datos históricos.
- Para publicar, probar con bun run test, integrar los cambios en develop mediante pull request (sin push directo ni force-push), desplegar manualmente en Dokploy, verificar logs y HTTPS. Mantener las peticiones de release autenticadas y protegidas contra CSRF. No iniciar una release real solo para probar el formulario.

## Actualización del dashboard

El acceso privado usa src/dashboard.ts, src/page.ts y src/metrics.ts. /health y / siguen públicos. Los datos de GitHub se sincronizan por GraphQL con la misma credencial y se guardan en SQLite. Los pedidos manuales se encolan en la misma tabla releases, sin endpoints para forzar un merge. Probar autenticación, filtros, origen y confirmación sin crear releases de producción de prueba. El secreto local no debe publicarse.

## OAuth y ampliación a cuatro proyectos

El panel usa GitHub OAuth con PKCE, sin permisos sobre repos y con ID numérico permitido. La credencial del worker es independiente. No guardar secretos en el repo. Ver README para la configuración. Los PRs de CI son Nihongo #258, Asaichi #319, Spoty #265 y Brave #224. Confirmar los merges en develop y consultar BATCH_REPOS y RELEASE_REPOS en Dokploy para ver la habilitación efectiva. Los PRs antiguos contra main se dejan intactos. Verificar la primera publicación nocturna en los logs, en particular el cambio de workflows en main. No ampliar permisos automáticamente.

## Verificación del 17 de diciembre

Los cuatro PRs de CI se integraron en develop con checks exitosos. Spoty pasó con Bun 1.4.5 y el contexto Docker aislado incluye build-id.sh. Verificado el acceso real con la identidad de GitHub del propietario. Asaichi y Spoty tienen autoDeploy desde main. El smoke de Asaichi verifica disponibilidad pero puede responder la versión anterior. La primera release sigue pendiente de comprobación. El PR de Stitch #248 de Nihongo fue cerrado tras integrar #257. No clasificar cierres de este tipo como rechazos. El envío a Stitch está inactivo sin OAuth de Google y workspaces. La API documentada permite contextos y tareas, sin una operación para ejecutar a demanda un loop existente.

## Panel de control por lotes

La vista privada usa `src/page.ts` y los recursos locales de `src/ui/`. El mapa agrupa los PRs por su último intento con los datos de `batches` y cruza cada entrada con el repositorio, número de PR y SHA exactos. El detalle conserva intentos anteriores y muestra el modelo seleccionado si el worker lo registró. Una integración en develop y una release a main son operaciones separadas.

Pull requests separa **Sin integrar** (`#prs`) de **Integrados** (`#prs-integrados`) antes de paginar. El contador de PRs integrados de Resumen abre la segunda lista. Ambas usan `integrated` de `src/metrics.ts`, que identifica el merge en GitHub o un lote terminado para la misma revisión. Un cierre por sí solo queda en Sin integrar.

`bun run preview` permite probar el panel con ejemplos locales. El servidor de producción conserva OAuth, origen y CSRF. La actualización de datos de `/dashboard/data` requiere sesión. Se verificaron las interacciones en Chromium con datos de ejemplo, sin crear releases reales. Tras integrar los cambios en develop mediante pull request, el despliegue manual de stitch-worker desde develop reinicia el proceso e invalida las sesiones anteriores.

## Prevención de la pausa de cbce499

El lote original de Nihongo se reencoló con los dos blobs comprobados y se retiró RECHECK_BATCH de Dokploy. Los lotes futuros comprueban automáticamente la equivalencia limitada de un test según README.md y src/equivalence.ts. Se reprodujo la comparación con el commit 46eee84852cf85e55a7ef8059d31299a4e0b0db0 y su padre. No confundir la validación del resultado con un merge exitoso. Buscar el nuevo ID del lote en el panel cuando haya cupo de revisión.
