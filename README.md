# Stitch Orchestrator

Worker Bun para franprince. Una réplica, SQLite en DATA_DIR, con estado público en https://stitch.franprince.dev y /health (puerto 3180, solo lectura). Por defecto procesa hasta cuatro proyectos en paralelo, con un lote activo por proyecto. Espera 30 segundos entre ciclos con trabajo y dos minutos en reposo. Procesa PRs abiertos no draft de ramas stitch/ del mismo repo hacia develop. Stitch usa develop para crear y dirigir los PRs. Como respaldo, el worker revisa cada cinco minutos los PRs abiertos de stitch/ a main en los proyectos con lotes activos y cambia su base a develop. También redirige borradores, pero espera a que estén listos para revisarlos. Deja fuera forks, ramas de release y otras ramas.

Las [especificaciones](specs/INDEX.md) describen el comportamiento esperado y enlazan cada cambio con su plan y sus tareas. Para mantenerlas al día con Chōwa, seguí la [guía de contribución](AGENTS.md#keep-documentation-and-specifications-current).

## Operación

- Requiere Bun 1.4.5 para la ejecución local (definido en .bun-version y package.json). Ejecutar bun install --frozen-lockfile, bun test y bun start. Con ENABLED_REPOS vacío o sin GITHUB_TOKEN el servicio permanece en pausa. Usar bun run status para ver los lotes. No ejecutar dos workers sobre el mismo conjunto de repos.
- Configurar ENABLED_REPOS como lista separada por comas sin espacios. BATCH_REPOS selecciona los que tienen CI para develop. RELEASE_REPOS habilita la publicación por separado. Nihongo requiere Verify de GitHub Actions. Asaichi requiere cuatro checks. Spoty requiere verify. Brave requiere Koma tests. Los PRs de ramas stitch/ esperan la revisión para ejecutar esos jobs.
- Usar un token fine-grained limitado a los proyectos autorizados con Contents y Pull requests de lectura y escritura, Actions y Metadata de lectura. No habilitar administración ni permisos de workflows. El worker no crea ni modifica workflows. Mantener los tokens fuera del control de versiones.
- Por repo configurar el prefijo en mayúsculas sustituyendo guiones por guiones bajos, seguido de _ROUTINE_ID y _ROUTINE_TOKEN. Las Routines de Claude reciben mode=batch, id, repository, base, base_sha, items con pr y head_sha, attempt y previous_pr si corresponde. Devuelven una rama claude/stitch-<id> con un solo commit sobre base_sha. Asunto Stitch-Result: <id> ok o blocked y trailer Claude-Session. La comprobación del trailer es de correlación, no una firma.
- El worker agrupa por defecto hasta cinco PRs sin archivos compartidos. Por defecto, un PR puede ir solo tras una hora. Se excluyen rutas sensibles según la lista de src/candidate.ts. El resultado debe tocar el mismo conjunto de archivos salvo la excepción verificada de un test equivalente descrita abajo. Claude revisa y corrige, el CI ejecuta los tests. Un fallo del check esperado admite una reconstrucción. El cupo global abarca una ventana móvil de 24 horas e incluye los reintentos y las recuperaciones. El panel privado muestra uso y próximo cupo en **Worker → Cupo de revisiones**. El límite es local y no mide el crédito disponible en Claude Max.
- Solo se integra en develop con SHA comprobado, check requerido exitoso, estado clean y sin revisiones que pidan cambios. Se vuelven a comprobar las fuentes antes del squash y antes de cerrar cada PR original. GitHub no ofrece una transacción atómica para esas operaciones. La recuperación automática separa los PRs de un lote fallido. Los PRs aprobados individualmente que esperan una revisión por cambio de base pueden compartir lote. Un PR de integración publicado o un borrador vinculado a un lote del worker bloquea nuevos lotes del mismo repo salvo cuando se verifica que corresponde al intento que se está reemplazando. Un borrador externo en una rama `claude/stitch-*` no reserva el proyecto. Los PRs reemplazados se conservan para diagnóstico.
- La CLI bun run sync y bun run review conserva el piloto individual sin escritura de ramas. No usar simultáneamente con el worker.

## Rama develop y despliegue del orquestador

`develop` es la rama predeterminada de `franprince/stitch-orchestrator` y la rama desde la cual se despliegan manualmente `stitch-worker` y `stitch-ui` en Dokploy. Los cambios del propio orquestador se integran únicamente mediante pull request hacia `develop`, sin push directo, sin force-push, sin borrado de rama y sin habilitar el auto-merge de GitHub. El worker puede integrar directamente un PR de Loop tras verificar la revisión y los dos controles de CI.

- Para actualizar el dashboard sin interrumpir los lotes, seguí la [guía de los dos servicios en Dokploy](docs/dokploy-dashboard.md). Tras el merge a `develop`, verificá el digest de la UI y desplegá solo `stitch-ui`. Mantené **Auto deploy** apagado en ambos servicios. El worker conserva la API, OAuth, una sola réplica y el volumen `/var/lib/stitch`. Los cambios de backend requieren su propio despliegue manual.
- **Protección de rama y auditoría local:** el cambio de `default_branch` desde `codex/stitch-queue` hacia `develop`, el retiro opcional de `codex/stitch-queue` tras confirmar cero PRs abiertos y cero commits adelantados, y la activación del Repository Ruleset `Protect develop` sobre `~DEFAULT_BRANCH` (`develop`) se ejecutan fuera del VPS con credenciales del propietario (nunca otorgar permisos `Administration` ni `Workflows` al token fine-grained de producción). Los workflows activos en `.github/workflows/ci.yml` y `.github/workflows/container-release.yml` reportan los checks obligatorios de PR `Verify` y `Build and smoke test container`; nunca requerir `Publish attested GHCR image` porque solo corre en eventos `push` sobre `refs/heads/develop` y bloquearía todos los PRs. Usar `bun run protect:develop` (auditoría de solo lectura por defecto; `--apply` para converger y `--delete-legacy-branch` para retirar la rama obsoleta) o seguir el respaldo manual en [docs/develop-branch-protection-proposal.md](docs/develop-branch-protection-proposal.md).

## Merge del PR original

En un lote de un solo PR, el worker sigue validando la sesión de Claude, el commit sobre `develop`, los archivos y las revisiones. Si el proyecto admite CI por etiqueta y todavía no hay un PR de integración para ese intento, hace squash del **PR original**. GitHub lo marca como integrado. Se conservan su título, su descripción y la conversación.

- Si el [merge de prueba de GitHub](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request) sobre la base revisada tiene el mismo árbol Git que el resultado de Claude, el PR conserva su commit.
- Si GitHub muestra una base anterior pero `develop` sigue en el commit revisado, el lote pasa a **Validando base**. El worker vuelve a comprobarlo en el siguiente ciclo. Si el desfase persiste y puede verificar la ascendencia y los dos padres del merge de prueba, sincroniza el PR con un commit que contiene el árbol aprobado y tiene como padres el commit original y la base revisada. Antes de solicitar CI exige un merge de prueba actualizado. Si cambió el PR o avanzó `develop`, la aprobación anterior no habilita el merge.
- Un intento individual en espera por `Inputs changed` que conserva el resultado aprobado puede retomar la validación una vez dentro del plazo de dos horas. Se comprueban el último intento, la sesión, el resultado, el PR y la base. Se conserva el consumo original del cupo.
- Si hay ajustes o un conflicto resuelto, se agrega un commit con el árbol aprobado. Su primer padre es el SHA original. Si la rama quedó atrás, se incorpora la base revisada como segundo padre. La actualización de la rama es [fast-forward](https://docs.github.com/en/rest/git/refs#update-a-reference). Un cambio concurrente obliga a volver a comprobar el PR.
- Antes del merge, el worker comprueba el árbol resultante, la base, el SHA final, las revisiones, los checks y el estado limpio. Una etiqueta de rechazo, el auto-merge externo o una inspección obligatoria impiden la integración directa. El mapa muestra la rama original y enlaza la corrección cuando la hay.
- Los lotes de varios PRs, los que ya abrieron un PR de integración y los proyectos con el workflow anterior siguen usando el PR de integración. El orquestador usa su propio flujo de revisión y CI fuera de los lotes.

### Activación por proyecto

Incorporá en `develop` el [parche de CI del proyecto](tools/single-pr-ci/) y desplegá el worker. Los parches se aplican desde la raíz del proyecto con `git apply /ruta/al/orquestador/tools/single-pr-ci/PROYECTO.patch`. El worker detecta la configuración en el SHA de la base de cada lote. El token del worker conserva sus permisos y el worker nunca modifica workflows.

Para proyectos nuevos, agregá `types: [opened, synchronize, reopened, labeled]` al evento `pull_request` y usá esta condición en cada job de PR.

```yaml
if: >-
  ${{ !startsWith(github.head_ref, 'stitch/') || (github.event.action == 'labeled'
  && github.event.label.name == 'stitch-ci' && github.base_ref == 'develop'
  && github.event.pull_request.head.repo.full_name == github.repository) }}
```

El worker crea la etiqueta `stitch-ci` si falta y la agrega al PR aprobado para disparar el [evento de GitHub Actions](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request). La etiqueta por sí sola nunca autoriza un merge. Hace falta una ejecución nueva del workflow previsto para ese PR, base, rama y SHA, con todos los jobs obligatorios exitosos. El reintento de Opus usa el SHA que falló y vuelve a aplicar la etiqueta tras publicar la corrección. Para probar el flujo sin servicios externos ejecutá `bun --no-env-file test src/original-pr.test.ts`.

## Actualizaciones de Dependabot

El worker busca PRs de Dependabot a `develop` en los proyectos habilitados, el propio orquestador y las apps importadas en Loops. Lee el registro en cada ciclo. Procesa un PR por proyecto a la vez y respeta las pausas. Un import necesita permisos de GitHub y CI de PR para poder integrarse.

El worker verifica la identidad de Dependabot, las firmas y el parche completo. Solo admite archivos de dependencias compatibles, imágenes y cambios de SHA de acciones existentes. Sincroniza ramas desactualizadas con el SHA esperado y reconoce los commits de sincronización por sus dos padres. La PC con `stitch-codex.service` usa la sesión de ChatGPT para revisar la evidencia filtrada. El veredicto queda asociado al contenido en `loop_effects`. Una respuesta perdida no dispara otra consulta.

Si un cambio en `bun.lock` pierde la restricción de libc de un paquete idéntico en todo lo demás, el worker puede restaurarla desde `develop` tras un veredicto de corrección. El commit requiere el SHA esperado. El nuevo parche vuelve a revisión y necesita CI propio.

El worker puede pedir una sola regeneración o rebase al bot y cerrar propuestas duplicadas o incompatibles con evidencia concreta. Antes de integrar, vuelve a comprobar el PR, las revisiones y la punta de `develop`. Exige una ejecución exitosa para ese PR, base y SHA. En Asaichi, la PC puede repetir los cuatro jobs tras confirmar un bloqueo de facturación y verificar que el workflow coincide con el de `develop`. Sin CI verificable, o si se necesita una migración o corrección externa, no se integra el cambio. Los estados quedan en `dependency_prs` y los cambios de estado aparecen como `Dependabot` en los logs.

### CI para nuevos proyectos

La [PC de respaldo](tools/pc-ci/README.md) detecta los repositorios que habilitás o importás en Loops. Si tienen `develop` y carecen de CI de PR, propone un workflow con un PR de un solo archivo. Lo integra después de comprobar la base, la punta y el resultado de las pruebas. Los workflows de PR existentes conservan sus controles.

La plantilla reconoce proyectos de Node con npm, pnpm o Bun y archivo de bloqueo, Python con uv o requirements, Go, Rust y `make test`. Si no encuentra una verificación compatible, el PR queda sin integrar. En Bookmark Save y las nuevas instalaciones privadas, ante un bloqueo de facturación confirmado, la PC ejecuta la misma verificación en una VM descartable. Los errores de pruebas siguen el diagnóstico habitual. Si el proyecto privado ya tiene CI de PR compatible, la PC abre un PR para adaptar sus workflows de Ubuntu. Conserva los comandos, los nombres de los jobs y las condiciones de publicación. Los repositorios públicos ejecutan CI en GitHub.

En PRs de Loops con **Stitch verify**, una tarea que terminó después de un pedido de corrección puede volver a revisión con la misma punta si ya tenía aprobación y no se registró un defecto en ese commit. El worker vuelve a exigir aprobación vigente y verificación del respaldo. Si GitHub conserva el rechazo de facturación junto al éxito, la PC comprueba el rechazo, el job de reemplazo y los demás checks. Si cambia la base, se solicita CI en GitHub con `stitch-ci` antes de evaluar otro respaldo.

Una sola etiqueta solicita todas las ejecuciones correspondientes al mismo PR. La PC verifica las anotaciones de facturación y vuelve a comprobar cada workflow antes de iniciar la VM. El worker exige que se ejecuten y pasen todos los jobs de PR de cada workflow para la base y la punta vigentes. Consultá los [requisitos y exclusiones del respaldo](tools/pc-ci/README.md#workflows-propios).

### Diagnóstico de CI de Dependabot

El worker verifica que el job haya corrido en el PR, la base y la punta actuales. Extrae señales de los pasos fallidos y descarta los logs completos y las URL firmadas. Si todos los fallos son transitorios, pide CI nuevo con la etiqueta `stitch-ci` tras uno y cinco minutos de espera, como máximo dos veces por base y punta. No envía estos fallos al modelo. Un bloqueo de facturación sigue el flujo de respaldo de la PC.

Para los demás fallos, Codex recibe el parche filtrado y las señales del diagnóstico por la suscripción de ChatGPT. Si devuelve `wait`, una respuesta inválida o no responde en 15 minutos, el worker pide una segunda opinión a la rutina de Claude del mismo proyecto. También usa esta alternativa para la evaluación inicial del parche. No usa claves de inferencia ni repite sesiones sin confirmar. Los IDs de job, los horarios y el número de intento no generan otra revisión del mismo fallo. Un diagnóstico distinto sí puede requerir otra decisión.

Claude recibe las referencias verificadas y las señales del fallo, sin parches ni logs. El worker valida la sesión, el commit vacío y los límites de la decisión. Puede ajustar una versión menor de apk en el Dockerfile de Alpine vinculado al paso fallido, pedir una regeneración de Dependabot o cerrar una actualización si se demostró la incompatibilidad. Ningún diagnóstico puede aprobar un merge. Antes de escribir comprueba de nuevo el intento, la evidencia, el PR y las revisiones. Cada cambio efectivo requiere revisión y CI exitoso para la base y la punta vigentes.

Si el diagnóstico sigue sin resolverse, pide una ejecución de confirmación dentro del mismo límite. Si se agotan los intentos, `unresolved` libera el turno del proyecto. El PR queda abierto y el worker vuelve a comprobar GitHub sin reenviar la evidencia. Las decisiones y los intentos quedan en `loop_effects`. Para la segunda opinión de Claude, configurá [las instrucciones de la rutina](tools/dependency-routine.md) con `bun tools/batch-routine.ts PROYECTO --loop`. La plantilla ya incluye el evento `labeled` que permite reintentos. La adaptación automática también lo incluye en los workflows compatibles. El worker no reetiqueta cambios de workflows ni integra sin CI verificable.

## CI de respaldo en la PC

Los lotes revisados empiezan en GitHub. Si los checks de un proyecto privado no arrancan, el worker espera la [verificación de facturación desde la PC](tools/pc-ci/). El servicio local solo pide un reintento para el mismo PR, base y commit cuando GitHub confirma el bloqueo. Requiere el workflow con la etiqueta `stitch-ci-pc` en `develop`. Los proyectos públicos y los PRs sin revisión quedan fuera del respaldo de lotes. Las releases verificadas de Asaichi Coffee tienen un control separado.

El [respaldo después del merge](tools/pc-ci/#checks-después-del-merge) también cubre las puntas de `develop` y `main` de los demás proyectos privados activos con checks compatibles. Usa el SHA integrado y publica el resultado verificado en GitHub como **Stitch post-merge / RAMA**. Si el proyecto solo tiene CI de PR compatible, la PC solicita primero un intento en GitHub desde una rama aislada. Las ramas de despliegue se mantienen intactas.

Si el PR de origen ya tenía un CI fallido, el worker comprueba los jobs de ese intento. En proyectos privados, si el propietario inició la ejecución y todos los fallos fueron de jobs de GitHub sin runner ni pasos ejecutados, el PR sigue a revisión normal sobre el `develop` vigente. La integración exige una ejecución nueva. Si tampoco arranca, la PC comprueba la facturación y realiza el reintento. Para recuperar un PR que ya quedó bloqueado por ese motivo, pedí **Nueva revisión** una vez. Si la revisión ya está en cola, no hace falta repetirla.

Mientras la PC comprueba un PR original o una integración aprobada, los demás proyectos pueden avanzar. El panel muestra los PRs elegibles que esperan el turno del proyecto y el número del PR en CI. La espera reserva el proyecto durante dos horas desde el pedido de CI del original o desde el inicio del lote de integración, sin contar las pausas. Una integración que sigue abierta después del plazo impide crear otra. Si `develop` avanza durante el CI, el worker puede volver a revisar el mismo commit aprobado una vez por cada base nueva. Exige otra revisión y una ejecución nueva con todos los checks. El intento de GitHub que no arrancó y los jobs de PC que quedaron en cola sobre la base anterior dejan de bloquear esa revisión. Un fallo de tests sigue requiriendo corrección.

Los lotes individuales aprobados que quedaron en **En espera automática** por `Candidate or inputs stale` o `Inputs changed` se recuperan cuando avanza `develop`. El worker comprueba que sigue vigente el mismo commit del PR y encola una revisión por base nueva. Vuelve a validar el resultado y exige CI nuevo. Si el PR original ya esperaba el respaldo, el panel muestra **CI en la PC** y lo cuenta **En curso** mientras se comprueban los resultados.

### Reintentos de CI de los lotes

Si GitHub limita las consultas o falla temporalmente la lectura de Actions, el worker conserva la revisión en curso y vuelve a consultar en otro ciclo. Se mantiene el plazo de la revisión. Una respuesta de envío incierta sigue reservada.

Si la ejecución termina con `cancelled`, `timed_out` o `startup_failure`, el worker comprueba los jobs y sus pasos. En el PR de origen, una interrupción sin fallos comprobados permite seguir a revisión cuando el propietario inició la ejecución del mismo PR y commit. El candidato necesita CI nuevo.

En un PR original o de integración ya aprobado con el workflow compatible con `stitch-ci`, el worker puede volver a pedir CI **una vez por lote** si la ejecución se interrumpió sin fallos en los jobs ni en sus pasos. Comprueba de nuevo el PR, las revisiones, la base y el commit. Conserva la sesión y el intento de corrección de Opus. No repite el pedido si ya hubo un reintento, hay un respaldo de PC reservado o se pierde la respuesta. Para integrar exige otra ejecución con los jobs requeridos completados con éxito en el nuevo intento.

En **Lotes**, abrí el detalle del lote y elegí **Integración → Reintentar CI** cuando un intento haya fallado o se haya cancelado y el lote esté en espera por CI. El worker comprueba que la revisión siga vigente, que no haya otro intento en curso y que sigan iguales los PRs, el commit y la base. Vuelve a solicitar los checks en GitHub sobre el mismo PR. Si el nuevo intento queda bloqueado por facturación en un repositorio privado, se aplica el mismo respaldo en la PC. Si se pierde la respuesta de GitHub, revisá Actions. El worker conserva el identificador del intento anterior para evitar duplicados.

## Corrección de CI

El worker consulta la última ejecución de `pull_request` del workflow configurado para la rama y el SHA de cada PR de origen. Las ramas `stitch/` suelen omitir los tests. Si no hay ejecución o se omitió, el lote puede seguir a revisión. Si está pendiente o el resultado es incierto, el worker espera. Para ejecuciones interrumpidas se aplican las [reglas de reintento](#reintentos-de-ci-de-los-lotes). Salvo el caso de los jobs que no arrancaron descrito arriba, una ejecución fallida interrumpe la revisión normal, incluso si es anterior al lote. El worker vuelve a comprobar el origen antes de iniciar la integración y antes del merge.

Si el fallo ya existe al armar el lote, Opus recibe el PR por separado sin esperar el plazo de agrupación. Si aparece después, el lote pasa a **Corrección en cola** y conserva los SHA y los límites de sesiones. El pedido de corrección mantiene `mode=batch` y añade `ci_fix` con la instrucción y los PRs, SHA, ejecuciones, intentos y enlaces afectados en `source_failures`. Para corregir el CI de una integración también se conserva `previous_pr`. Los logs no se incluyen en el pedido.

La corrección debe cambiar el parche dentro del alcance original. Si la solución exige otros archivos, la rutina debe devolver `blocked`. Un cambio de SHA o de numeración de líneas por sí solo no cuenta como corrección. Solo se da por atendido el intento de CI de origen enviado a Opus. Un nuevo fallo frena la integración otra vez. Siempre se exige CI exitoso sobre el candidato.

En modo `codex`, la CLI revisa el parche corregido. En modo `github`, un fallo de CI también interrumpe la espera de una revisión remota. Después de comprobar la corrección de Opus, el worker exige las revisiones del SHA de cada PR original antes de publicar la corrección o abrir el PR de integración.

El panel muestra **Corrigiendo CI** mientras trabaja Opus. El detalle del lote enlaza la ejecución de origen. **Revisión OK** indica el veredicto de código. El resultado de CI figura en el paso de integración.

## Alta de un proyecto

El alta se inicia al incluir un nuevo repo de franprince en ENABLED_REPOS y BATCH_REPOS de stitch-worker en Dokploy y redesplegar. Si se omite BATCH_REPOS se usa ENABLED_REPOS. Un BATCH_REPOS vacío pausa el procesamiento. Dar acceso al token por sí solo no habilita el repo. Los nombres admiten minúsculas, números y guiones. Se aceptan también franprince/nombre y la URL de GitHub. El propio orquestador queda excluido. Para Brave se conserva la clave brave-video-downloader en SQLite y Dokploy y se usa video-downloader-plugin en GitHub.

1. Incorporar el repo al alcance de la credencial de GitHub. Configurar sus dos rutinas de Claude Code y su workspace de Loop. Por ejemplo, para mi-proyecto se usan MI_PROYECTO_ROUTINE_ID, MI_PROYECTO_ROUTINE_TOKEN, MI_PROYECTO_OPUS_ROUTINE_ID, MI_PROYECTO_OPUS_ROUTINE_TOKEN y MI_PROYECTO_STITCH_WORKSPACE.
2. En Stitch Loop, elegir Context → Code → menú del repo → Edit base branch → develop. La selección fija tanto el punto de partida de las tareas como el destino de sus PRs. Si queda en blanco, Loop hereda la rama predeterminada de GitHub. El alta publica además un contexto con las reglas de integración una vez por versión y espacio.
3. El worker comprueba propietario, estado, main y workflows antes de cambiar GitHub. Se espera un workflow activo ci.yml con el job Verify. Para elegir otro usar MI_PROYECTO_CI_WORKFLOW y MI_PROYECTO_CI_JOBS con nombres separados por comas. La validación exige pull_request con branches que incluya develop y la condición de [CI por etiqueta](#activación-por-proyecto) o la anterior `if: ${{ !startsWith(github.head_ref, 'stitch/') }}` en los jobs de PR. Separar los jobs exclusivos de push. Proteger también los eventos push de ramas de trabajo y limitar producción a main en el proveedor.
4. Si falta develop se crea a partir de main, sin reescribir ramas existentes. El alta comprueba que develop sea predeterminada e intenta fijarla si aún es main. Si GitHub requiere permisos de administración ejecutar localmente `bun run onboard franprince/mi-proyecto` con gh autenticado y los mismos ajustes de CI. El comando valida, configura la rama y migra los PRs. El token de administración local queda fuera del VPS. La verificación se repite cada diez minutos hasta completarse.
5. Revisar Worker → Alta de proyectos. El worker redirige los PRs existentes por páginas, valida origen y SHA antes de cambiarlos y solo admite lotes con ambas rutinas configuradas. Los proyectos nuevos comparten el cupo automáticamente. Las releases requieren implementar el monitor de producción en src/releases.ts y habilitar el proyecto explícitamente. El alta por sí sola no despliega a producción.

### Verificar las rutinas de integración

Al dar de alta o renombrar un proyecto, revisá **Repository** e **Instructions** en las dos rutinas de integración de Claude (Sonnet y Opus). Seleccioná únicamente el nombre actual de GitHub. Para Brave, el worker conserva la clave `brave-video-downloader` y envía `franprince/video-downloader-plugin`. Las rutinas independientes de revisión y validación usan [otro protocolo](tools/cloud-review.md).

El primer comando genera las instrucciones con el nombre canónico y el máximo de PRs que admite el worker. El segundo compara el repositorio seleccionado en Claude y una copia del texto de **Instructions** con esos valores. Ignora diferencias de espacios y saltos de línea. Ambos comandos son locales y no disparan sesiones.

```sh
bun --no-env-file tools/batch-routine.ts brave-video-downloader
bun --no-env-file tools/batch-routine.ts brave-video-downloader --check franprince/video-downloader-plugin < instrucciones.txt
```

## Límites y pausa

Abrí **Worker** en la barra superior o **Loops → Configuración**. Ambas opciones abren el mismo panel. **Guardar cambios** aplica los valores sin reiniciar el worker y respeta las pausas. El servidor guarda los controles en una sola transacción de SQLite. Si otra pestaña los cambió, revisá los valores actuales antes de guardar otra vez.

| Ajuste                       | Inicial | Rango     | Alcance                                                                                        |
| ---------------------------- | ------- | --------- | ---------------------------------------------------------------------------------------------- |
| Tareas simultáneas de Stitch | 5       | 1–20      | Inicios automáticos y manuales de Loops entre todos los proyectos                              |
| Consultas por API en 24 h    | 48      | 0–9999    | Ventana móvil compartida para las consultas automáticas a las API de modelos                   |
| Lotes simultáneos            | 4       | 1–4       | Un lote activo por proyecto hasta completar el límite global                                   |
| Máximo de PRs por lote       | 5       | 1–15      | PRs compatibles en una revisión nueva                                                          |
| Con trabajo                  | 30 s    | 15–120 s  | Espera entre ciclos cuando hay lotes activos, trabajo pendiente con turno o releases en curso  |
| En reposo                    | 120 s   | 30–240 s  | Espera entre ciclos cuando no hay trabajo. Debe ser igual o mayor que el intervalo con trabajo |
| PR individual                | 60 min  | 0–120 min | Desde la creación del PR. El valor 0 elimina la espera de agrupación                           |

Los límites guardados, incluidos los de Loops, se conservan al actualizar. Los valores iniciales se aplican solo cuando falta un ajuste. Al bajar el paralelismo se dejan terminar las tareas y lotes activos. Los lotes en revisión, CI, merge o cierre reservan turno y sus reintentos conservan los PRs originales. La pausa completa de un proyecto libera su turno y conserva el lote y el cupo consumido. Los ciclos del worker no se superponen. La sincronización del panel con GitHub y la consulta de Loops tienen sus propios intervalos.

En **Cupo de revisiones** se guarda el límite de intentos en una ventana móvil de 24 horas. Una instalación nueva comienza con seis sesiones. Cero en el campo global elimina el límite diario local de lotes. Los turnos, pausas, límites por proyecto y las restricciones de Claude siguen vigentes. Cada intento consume una sesión, independientemente de cuántos PRs incluya. El campo por proyecto admite un máximo adicional. Vacío conserva el reparto automático y cero frena las revisiones nuevas de ese proyecto.

**Pausar revisiones** frena nuevas sesiones sin cambiar los límites ni interrumpir lotes activos o releases. **Guardar y reanudar** aplica los valores y solicita un ciclo inmediato. Si el worker está ocupado, el ciclo espera a que termine. Un cupo agotado requiere aumentar el límite o esperar a que venzan las sesiones. El panel muestra el cupo local, independiente del consumo de Claude Max.

### Pausa completa

La sección Pausa completa del indicador del worker permite detener todo el orquestador o un proyecto en particular. Se suspenden la sincronización, el alta, la redirección de PRs, las revisiones, los merges y cierres, las releases manuales y nocturnas, el monitoreo y los avisos a Stitch. El panel y el estado de salud siguen sirviendo los datos guardados. Las tareas ya entregadas a servicios externos pueden terminar. Los loops de Google mantienen su programación independiente.

Al reanudar, el worker comprueba los pendientes y conserva las demás pausas, incluidos los límites individuales y la pausa de nuevas revisiones. Si pasó toda la ventana nocturna durante la pausa, la siguiente ejecución será la próxima noche o mediante un pedido manual. Los plazos de espera de un lote o release descuentan la unión de los intervalos de pausa. Los horarios reales de los commits, checks y sesiones se conservan. Las pausas se registran en SQLite y sobreviven a los despliegues.

## Selección de lotes

El worker examina hasta 15 candidatos por proyecto en cada pasada. Suma los PRs compatibles hasta el máximo configurado y omite los que comparten archivos o harían que el lote supere las 2500 líneas agregadas y eliminadas o los 300 archivos. Los PRs omitidos por esos motivos quedan para otros lotes. Con dos o más PRs puede iniciar la revisión sin esperar a completar el lote. Si queda uno solo, espera el plazo configurado para **PR individual** desde la creación del PR, incluso con el máximo en 1.

Los pedidos de **Nueva revisión** tienen prioridad. Pueden compartir lote con otros pedidos, con PRs aprobados individualmente que necesitan otra revisión porque avanzó `develop` y con PRs nuevos compatibles. Si no hay otro PR compatible, el pedido o la recuperación puede salir sin esperar. El worker verifica cada commit y reserva todos los pedidos del lote en una sola transacción. Cada lote usa una sesión. Los conflictos de los pedidos en cola, las resoluciones de Astra, las correcciones de CI y las recuperaciones por bloqueo o sesión incorrecta siguen por separado.

Se atiende primero al proyecto con menos sesiones en las últimas 24 horas. Los empates se resuelven dando prioridad al que lleva más tiempo sin revisión. Cada proyecto activo conserva un primer turno. Los turnos adicionales se distribuyen por el mismo criterio. Si un proyecto no tiene PRs aptos puede quedar un turno reservado. Un fallo de CI queda en Corrección en cola hasta que tenga turno, con comprobación de las entradas antes de reintentar. Un lote activo sigue procesando su resultado aunque se agote el cupo.

Los PRs de más de 30 archivos o 1250 líneas pasan por separado a Opus. El máximo por PR es de 299 archivos y 2500 líneas. El panel y el worker consultan todas las páginas de archivos. Si cambian las versiones o la lista está incompleta, esperan a poder verificarla. Un PR de interfaz o pruebas dentro de estos límites puede integrarse después de pasar la revisión y el CI.

Antes de formar un lote, el worker comprueba el alcance. Cuando se configuró la rutina de Loop, reutiliza su aprobación para el mismo diff o le solicita la evaluación pendiente. Las propuestas de corrección y las plantillas de entorno conservan su evaluación específica. Sin rutina, Astra evalúa el diff de cada PR candidato y los cambios concurrentes en los mismos archivos de `develop`. Usa la API paga con `OPENAI_API_KEY` o la clave de Astra del proyecto. Hay hasta tres evaluaciones simultáneas. SQLite conserva la decisión y la huella del diff. Para las evaluaciones nuevas, el detalle privado del PR muestra el motivo, el modelo y la base evaluada para el commit consultado. Las explicaciones con posibles credenciales se omiten. El worker conserva las decisiones confirmadas. Si cambia el commit del PR o la base, se requiere una evaluación nueva. Los logs de Dokploy muestran `Astra scope`, proyecto, PR, commits y resultado.

Si el proveedor devuelve HTTP 429, el worker guarda en SQLite una pausa de cinco minutos para esa clave. Si hay una clave de Fable configurada, puede pedirle una evaluación independiente sobre el mismo diff durante la pausa de Astra. Si Astra devuelve un error sin veredicto, el worker espera cinco minutos antes de consultar a Fable. Las consultas adicionales se facturan por API. Una evaluación independiente fallida no se repite automáticamente salvo ante otro HTTP 429.

En la primera actualización, los registros históricos `manual` con huella y sin detalle o con el mensaje de error original de Astra pasan a `unconfirmed`. Solo se reevalúan si el PR vuelve a ser candidato y coincide toda la evidencia. Se usa Fable si está disponible o Astra con razonamiento alto. Una decisión manual con motivo explícito se conserva. Los envíos interrumpidos sin respuesta confirmada siguen reservados.

Si un PR de Loop con automatización activa recibió un rechazo de alcance sobre el diff actual, el worker puede pedir a Opus una corrección aislada. Consume un turno y requiere evidencia completa, una rama de Stitch sin conflictos ni rechazos en GitHub y el flujo de CI individual verificado. Quedan fuera las rutas protegidas, los cambios que requieren inspección y los PRs en observación. La sesión de corrección nunca integra el PR. Se exige un parche distinto en las mismas rutas y una evaluación nueva que confirme que resuelve el riesgo original. Solo entonces se actualiza la rama del PR sin forzar el cambio. El commit nuevo comienza desde cero con evaluación de alcance, revisión y CI.

Si Opus devuelve `blocked` con una explicación verificable en el commit de su sesión, el worker puede reservar un segundo turno y consultar una vez a Fable o Astra con razonamiento alto. Solo una propuesta concreta en una ruta del diff permite otra corrección aislada. La consulta se factura por API y todas las comprobaciones siguen vigentes. Si el segundo intento falla, se espera otro commit. Un envío sin confirmar nunca dispara otra sesión.

Mientras el proyecto espera una revisión o el CI de respaldo, el worker continúa las evaluaciones de alcance pendientes de una en una. Si un rechazo admite corrección automática, reserva el próximo turno disponible para ese PR tras los pedidos del operador. La reserva sobrevive a un reinicio. Antes de enviar la corrección se vuelven a verificar el permiso de Loop, la base, el commit, las revisiones y el CI de origen. La decisión sobre el diff original se conserva.

Tras actualizar una rama, el worker espera hasta dos minutos si GitHub todavía informa el commit anterior. Si ya había suspendido la revisión por ese retraso, puede retomar el CI cuando coinciden el resultado de la sesión, la rama, el commit publicado, el árbol de prueba y la base revisada.

La autorización del alcance permite iniciar la revisión configurada. Se mantienen el revisor principal, la rutina de integración, los límites, las pausas, las revisiones de GitHub y el CI. Los cambios de backend pasan por Opus, incluso con diffs pequeños. Los de más de 1250 líneas con backend de producción requieren inspección tras la revisión.

### Descripción del PR de integración

Al abrir un PR hacia `develop`, el worker usa la [plantilla de integración](src/integration-template.md). Cada propuesta enlaza el PR y el commit revisado. El recuento de archivos y líneas corresponde al candidato final. La descripción también identifica a los revisores, los controles de CI exigidos y los intentos anteriores por fallos de CI. Los PRs ya abiertos conservan su descripción.

Para indicar **qué se ajustó y por qué**, el worker compara las líneas añadidas y eliminadas de cada propuesta con las del candidato, usando los SHA del lote. Un cambio de numeración o de contexto por sí solo no cuenta como ajuste. Una comparación incompleta se marca como no verificable. En un reintento se distingue lo que cambió frente al candidato fallido de lo que cambió frente al original. Si se omitió un test equivalente, se indica la ruta y el motivo.

La rutina recibe `integration_notes` en el pedido habitual. Para un resultado `ok` puede incluir en el cuerpo del commit una línea por PR, sin modificar el asunto ni el trailer de sesión.

```text
Stitch-Note: {"pr":274,"summary":"Comprueba el contador de palabras.","change":"Actualicé el texto esperado en la prueba.","reason":"El contador ya usa el singular para una palabra."}
```

Si no hubo ajustes, `change` y `reason` quedan vacíos. Cuando falta el resumen se usa el contexto disponible del PR original. Si una rutina anterior solo describe una corrección general, se presenta como explicación del lote. Si falta el motivo se indica expresamente. Estas notas no intervienen en la aprobación ni en el merge.

Podés editar el texto y el orden de `{{scope}}`, `{{comparison}}`, `{{base}}`, `{{head}}`, `{{proposals}}`, `{{adjustments}}`, `{{validation}}` y `{{files}}`. El worker conserva fuera de la plantilla el identificador del lote y los SHA que usan las notas de release. Si el cuerpo supera 60 000 bytes, compacta el detalle y mantiene el enlace a la comparación completa. Para verificar la plantilla ejecutá `bun --no-env-file test src/integration-notes.test.ts`.

### Recuperación automática de lotes

Si una regla anterior dejó en inspección un PR individual aprobado por Opus, el worker comprueba el cambio actual y el resultado anterior contra los límites vigentes. Si la inspección ya no corresponde, puede iniciar una nueva revisión individual para reemplazar ese intento. Astra debe evaluar el diff sobre la base actual. Se mantienen las comprobaciones de GitHub, la revisión y el CI. El resultado anterior nunca se integra por esta vía.

El worker aplica las mismas reglas a los lotes históricos y nuevos en los proyectos activos. Al encontrar un bloqueo de Claude, una revisión fuera del alcance, cambios de origen o un segundo fallo de CI, vuelve a consultar en GitHub cada PR de origen. Conserva el intento, su veredicto y sus SHA. La ficha del lote en el panel muestra el motivo y enlaza cada nueva revisión.

- **Recuperación en cola.** Opus revisa cada PR apto sobre la versión actual de `develop` con el SHA vigente del PR. Solo los reintentos compatibles por cambio de base de un PR aprobado pueden compartir lote. Se exigen una revisión y un CI nuevos. Se priorizan los PRs que no cambiaron y se omite la espera para agruparlos. Se respetan el turno del proyecto, las pausas, los límites de sesiones y las releases activas.
- **Alcance.** Astra evalúa qué cambia en el código, incluidas las pruebas y la interfaz. Ante riesgo en permisos, cobros, credenciales o integridad de datos, o una decisión que siga siendo incierta tras la evaluación, se exige revisión manual. No hay excepciones por proyecto, número de PR o nombre de componente.
- **Protecciones.** Se mantienen las restricciones sobre credenciales, configuración de ejecución, despliegues, rutas inválidas y renombres. El worker no envía parches incompletos ni material de credenciales detectado a Astra. Si falta la clave o GitHub no entrega evidencia completa, no se inicia la revisión. El worker vuelve a comprobar la disponibilidad. Si el revisor principal Astra devuelve HTTP 429, el lote espera cinco minutos y vuelve a validar las entradas antes de reenviar la consulta. Un envío de revisión primaria sin confirmar sigue requiriendo intervención.
- **Ejemplos de configuración.** En `.env.example` solo se admiten adiciones de hasta diez líneas de comentarios en un único bloque sobre límites numéricos. La revisión recibe el SHA del archivo y un diff con el contexto, el texto libre y los nombres de variables ocultos línea por línea. El cambio en la evidencia exige una nueva evaluación de estas plantillas. El resultado debe conservar exactamente el mismo archivo. Una asignación activa, un cambio concurrente en esa ruta o una posible credencial impiden la admisión automática.
- **Envío rechazado.** Si Claude rechaza la solicitud (HTTP 400, 401, 403, 404 o 429) no se creó ninguna sesión. El lote conserva su turno y se reintenta en cada ciclo durante una hora como máximo. Un error de red, un 5xx o una respuesta sin sesión válida siguen siendo envíos inciertos.
- **Sesión incorrecta.** Si el commit llega sin la identificación de sesión esperada, se descarta. El worker puede pedir una sola revisión independiente por PR y commit para este problema, aunque ya hubiera separado el PR de un lote. Si vuelve a ocurrir, espera intervención. Los resultados tardíos con sesión incorrecta y los envíos inciertos quedan fuera del reintento.
- **Sesión de corrección.** Si faltó la identificación al corregir el CI de una integración de un solo PR, el worker comprueba que la integración anterior sigue abierta, con la misma rama y commit, sin rechazos ni cambios solicitados. Para el mismo origen conserva el intento 2 y el pedido de corrección. Se sigue exigiendo un parche distinto al fallido y un CI nuevo.
- **En espera automática.** Si Opus ya bloqueó un PR individual, el worker espera que cambie el commit del PR o de `develop` antes de gastar otra sesión en la misma revisión. Se puede pedir **Nueva revisión** para repetirla manualmente. Si se demora la respuesta de Claude, espera la misma sesión. Ante un problema externo de CI o una revisión pendiente vuelve a consultar el PR de integración original. Una sesión de resultado incierto no se reenvía a ciegas. Los cambios solicitados, una rama ajena o un resultado inválido impiden el merge.
- **Reemplazado.** Cada PR conserva el enlace a su lote de origen, incluso cuando comparte el nuevo intento con otros PRs. Cada revisión admite una recuperación automática por repositorio, número y SHA. La corrección de CI, la sesión incorrecta y la actualización de una base aprobada tienen sus propios límites. Agotados los reintentos, se espera un nuevo commit o una revisión manual. Un PR cerrado o ya integrado se omite. La recuperación automática solo cierra los originales tras confirmar el merge del candidato y comprobar que siguen en la revisión esperada.

La reserva queda en la misma transacción de SQLite que el lote nuevo, antes de contactar con Claude. Para seguirla en Dokploy buscar `Recovery` y el número del PR. Para probar el flujo sin servicios externos ejecutar `bun --no-env-file test src/auto-recovery.test.ts`.

### Desbloquear en lote

En **Resumen** o **Pull requests → Sin integrar**, elegí **Desbloquear en lote**. El número indica cuántos PRs admiten alguna de estas acciones con los filtros actuales, incluidas las demás páginas. Desde el detalle de un lote podés limitar la selección a sus PRs vigentes. Marcá PRs individuales o usá la casilla de cada grupo.

- **Conflictos con develop** tiene prioridad cuando un PR también está bloqueado por revisión. Elegí el modelo para generar las propuestas. Si ya hay una en curso o lista, el panel la recupera. Compará los cambios, seleccioná las propuestas que quieras aplicar y confirmá **Aplicar a…**. Cada rama se verifica y actualiza por separado. El nuevo commit pasa por los controles habituales.
- **Revisión bloqueada** ofrece **Corregir con Astra y Opus** o **Cerrar y quitar de la lista**. En la confirmación podés cambiar la acción de cada PR. Revisá los commits y autorizá por separado el uso de las API y los cierres sin merge. Si el modelo no encuentra una solución segura, el PR sigue abierto.
- **Manuales** permite reevaluar los PRs seleccionados con Astra y Opus. Cada PR se revisa por separado. La confirmación identifica los que seguirán requiriendo inspección. Este grupo solo admite reevaluaciones.

Mantené el diálogo abierto durante el envío. Si lo cerrás, los pedidos enviados siguen su curso y los pendientes se detienen. Un PR desactualizado se omite. Si se pierde la respuesta de una operación, comprobá su estado antes de repetirla. Los cierres confirmados salen del mapa y la lista habitual. Consultalos en **Pull requests → Cerrados** o **Resumen → Filtros → Estado del lote → Descartado**.

### Reevaluar PRs manuales

En **Pull requests → Sin integrar → Manuales**, elegí **Reevaluar con Astra** en la fila o el detalle del PR. Para varios PRs, usá **Desbloquear en lote → Manuales**. Verificá los commits y autorizá el envío de los diffs a la API de OpenAI con facturación por uso. El servidor necesita la clave de Astra y la rutina de Opus del proyecto.

- Si la revisión del commit quedó sin una decisión, Astra lo vuelve a revisar sobre el `develop` actual. También podés usar esta opción si pasó una hora sin respuesta a un pedido confirmado a Codex. El worker consulta los comentarios y hallazgos vigentes en GitHub. Si Codex comentó sin indicar una línea y Astra aprueba, Opus tiene que revisar el comentario y descartar el bloqueo antes de continuar.
- Si el PR requiere inspección por cambios de datos o backend, podés pedir la segunda opinión antes o después de la revisión de Opus. El candidato queda disponible en **Ver commit revisado** en el detalle del lote. La inspección sigue siendo obligatoria y el worker no lo integra automáticamente.
- Las rutas protegidas, los envíos sin confirmar y el propio orquestador quedan fuera de esta acción. Resolvé primero los conflictos con `develop`. Si Astra no puede decidir, el PR queda **En observación** hasta que elijas **Retomar**.

El pedido conserva el historial y el selector del proyecto. Respeta las pausas, los cupos y los turnos. El worker comprueba de nuevo el SHA antes de enviar el diff. La integración requiere la verificación de Opus, las revisiones del proyecto y el CI habitual.

### Resolver un bloqueo

En **Resumen → Mapa de lotes**, pulsá **Resolver** debajo de **Bloqueado**. Si hay varios PRs, elegí **Resolver bloqueo** junto al que quieras tratar. También podés hacerlo desde **Pull requests**. La decisión afecta solo al PR seleccionado y está disponible mientras la recuperación automática siga pendiente.

- **Usar Astra** pide una revisión y una propuesta de corrección para el commit mostrado. El worker usa `OPENAI_API_KEY` del servidor. El panel pide autorización para enviar los diffs a la API de OpenAI con facturación separada. El worker valida el commit y la base, respeta turnos y cupos, y entrega la propuesta a Opus para su verificación e integración. Siguen vigentes los controles del proyecto y el CI. El selector de los próximos lotes queda intacto.
- **Cambio de commit tras un rechazo de alcance.** Si el worker dejó el PR en observación por un rechazo de alcance, vuelve a evaluar un commit nuevo cuando coinciden el pedido fallido, su motivo, el lote y el SHA anterior. El worker comprueba el nuevo SHA en GitHub y conserva el rechazo anterior. Una observación elegida desde el panel o una operación sin confirmar sigue requiriendo intervención.
- **Pasar a observación** mantiene el PR abierto y detiene la recuperación, incluso si llegan commits nuevos. Para reanudarlo, elegí **Filtros → Estado del lote → En observación** y pulsá **Retomar**. El worker vuelve a comprobar el PR actual.
- **Descartar** requiere confirmar **Cerrar PR en GitHub**. Stitch comprueba el PR y su commit, y solicita el cierre sin merge. Si no puede verificar el resultado, deja el PR en observación. Comprobá su estado en GitHub antes de retomarlo.

## Releases de producción

En **Releases**, pulsá el horario debajo del proyecto para configurar la publicación. Solo se habilitan los proyectos de `RELEASE_REPOS`. Cada uno puede quedar en **Solo manual** o programarse por días y hora de Buenos Aires. Por defecto el worker busca cambios todos los días a las 23:00. La ventana dura una hora y mantiene la fecha local de inicio aunque cruce medianoche. Cada proyecto admite una solicitud programada por fecha y una sola release activa. Los horarios se guardan en SQLite y sobreviven al reinicio. Cambiar el horario no cancela una solicitud en curso.

El tiempo máximo se configura entre 15 y 1440 minutos, con 180 por defecto. Las pausas no consumen ese tiempo. Para errores transitorios se admiten de 0 a 10 reintentos, con 4 por defecto. La espera inicial se configura entre 1 y 60 minutos y se duplica hasta 60. El worker respeta también la renovación del cupo REST de GitHub. Los límites se fijan al encolar la solicitud o al reintentar manualmente. El detalle muestra el error y el próximo intento.

Si ya existe un PR, el worker verifica que sea el único de release en el repositorio y que coincida con su último candidato registrado. Si avanzó `develop`, comprueba el historial, la punta, la base, las revisiones y las notas originales antes de integrar el nuevo commit en la misma rama, sin forzar. Regenera las notas y exige una ejecución nueva del workflow sobre el PR, la base y la punta exactos. Los jobs omitidos o sin iniciar impiden el merge. Si cambió `main`, la rama fue modificada por fuera de Stitch o la actualización tiene conflictos, el worker se detiene. En el repositorio privado de Asaichi Coffee, si GitHub no inició los checks de un PR de release por facturación, la PC verifica el bloqueo y pide una sola ejecución nueva de los cuatro jobs. El worker exige el PR, la base, la punta, el intento y los resultados de la nueva ejecución. El respaldo no publica por sí mismo ni cambia los controles posteriores al merge.

**Reintentar release** retoma la última solicitud fallida o bloqueada. Tras un envío interrumpido el worker busca evidencia en GitHub antes de avanzar. Si no puede confirmar una escritura, conserva el bloqueo sin duplicarla. Después del merge, **Verificar producción** comprueba únicamente la publicación de ese commit.

En la terminal del contenedor stitch-worker en Dokploy, dentro de /app, podés adelantar una release con una versión única.

```sh
bun run release nihongo-renshuu manual-20261217-1
bun run status
```

El comando agrega una solicitud a la misma SQLite que usa el proceso activo. Ejecutarlo en otro equipo no activa el worker remoto. No evita los checks. Para detener también una solicitud en curso, pausá el proyecto. Para actualizar un PR verificado y comprobar el CI sin publicar en `main`, usá `bun src/service.ts refresh-release REPO NUMERO_DE_PR`. La solicitud no puede crear un PR ni hacer merge a producción.

El worker crea release/VERSION desde el SHA de develop. Si hay commits exclusivos de main los incorpora en esa rama antes de abrir el PR contra main. Exige un workflow de PR de esa rama y SHA, jobs esperados exitosos, merge limpio, sin cambios solicitados ni movimiento de las ramas. Conserva la historia mediante merge commit. Esta política aplica al worker, no a terceros.

Después del merge correlaciona el SHA con los workflows de main. Nihongo requiere CI, Release y un deployment Production exitoso de Vercel, incluyendo el commit de semantic-release si lo hay. Asaichi requiere Store checks y Post-deploy smoke. Si GitHub rechaza los jobs por facturación después del merge, la [PC](tools/pc-ci/#verificación-de-producción) verifica el mismo commit en cinco máquinas descartables. El panel enlaza la ejecución de respaldo al completarse. Los intentos originales permanecen en GitHub. Un fallo real sigue bloqueando la release. Los resultados aparecen en los logs de Dokploy y bun run status. Si vence el plazo configurado sin confirmación, la release queda bloqueada. No hay rollback automático. Ante fallo inspeccionar el PR, los logs y el deploy antes de resolverlo. Spoty exige verify y Production health con la huella del build. Brave exige Koma tests y Publish Koma con el ZIP y su checksum.

### Notas de release

Las releases manuales y nocturnas usan la [plantilla Markdown](src/release-template.md). Se pueden cambiar el orden, los títulos y el texto fijo. El generador sustituye `{{project}}`, `{{version}}`, `{{summary}}`, `{{comparison}}`, `{{base}}`, `{{head}}`, `{{develop}}`, `{{changes}}`, `{{impact}}`, `{{history}}` y `{{validation}}`. Tras editarla, ejecutá `bun test` y desplegá el worker.

- **Origen.** Se compara el SHA de `main` con el de la rama de release después de sincronizarla. La lista de cambios sigue el primer padre de `develop` y el historial incluye también los commits de ramas secundarias. El worker comprueba la base y el SHA del merge antes de atribuir un PR. En los lotes de Stitch enlaza el PR de integración y los originales si sus revisiones coinciden. Ante referencias dudosas conserva el enlace al lote o al commit.
- **Descripción.** Para incluir una explicación específica agregá una sección `## Notas de versión` o `## Release notes` en el PR de origen. Escribí qué cambia para quien usa el producto y si requiere alguna acción. Si falta, se muestra el comienzo de `## Resumen` o `## Summary` como contexto de la propuesta. Se conservan el idioma y el título originales. La clasificación por prefijo, los conteos y los vínculos se generan sin consumir sesiones ni créditos de IA.
- **Límites.** Si faltan páginas de commits se reintenta antes de publicar el PR. A partir de 300 archivos se señala el posible recorte de la lista de GitHub y se omiten los totales de líneas parciales. Si el cuerpo supera 60 000 bytes se reducen secciones completas y se conserva el vínculo a la comparación por SHA.
- **Panel.** Abrí una fila en Releases para ver los cambios por categoría y desplegar los archivos y commits. La ruta privada `GET /dashboard/release-notes` recupera el detalle desde SQLite para el repo y la versión elegidos. Al arrancar, el panel reconstruye las notas faltantes de las últimas 12 releases con PR por proyecto sin modificar GitHub.

## Stitch Loop opcional

Guardar STITCH_ACCESS_TOKEN en Environment de stitch-worker en Dokploy y el ID del workspace sin el prefijo workspaces/ en cada variable con sufijo _STITCH_WORKSPACE. Las claves de Google con prefijo AQ. o AIza se envían como x-goog-api-key. Un token OAuth se envía como Bearer y requiere renovación externa. La comunicación con Google solo usa la credencial de Stitch. La rutina del repositorio evalúa sugerencias. Sin rutina, Astra usa una clave independiente. El servicio busca tareas por URL de PR y publica un contexto de integración con identificadores y enlaces, sin diffs. No cambia el nivel de autonomía de Google. Revisar la tabla feedback ante fallos de entrega. No se reintentan automáticamente envíos ambiguos.

https://stitch.google.com/loop/docs/api-reference

### Inicio automático de Loops

Cada proyecto seleccionado, incluidas las apps importadas, participa desde la próxima sincronización válida. Al actualizar, el worker elimina las exclusiones anteriores de **Manual** y conserva las pausas explícitas y la capacidad guardada. Para detener un proyecto usá **Worker → Pausa**. Las operaciones que ya llegaron al proveedor pueden terminar durante la pausa.

El worker necesita acceso al workspace, a GitHub y a un modelo. En proyectos sin rutina, Astra usa `OPENAI_API_KEY` o `<PROYECTO>_ASTRA_API_KEY`. Con `ANTHROPIC_API_KEY`, Fable puede evaluar directamente o dar una segunda opinión. Los proyectos con lotes conservan sus rutinas de integración. Mantené el propio orquestador fuera de `ENABLED_REPOS`, `BATCH_REPOS` y `RELEASE_REPOS`.

1. **Sincronización.** El worker comprueba el repositorio, la rama `develop`, el estado de Stitch y los PRs. Un fallo de acceso afecta al proyecto correspondiente. El panel muestra la causa de la espera. La sincronización sigue activa aunque se agote el cupo de modelos.
2. **Selección.** El worker solicita soluciones para sugerencias sin propuestas. Antes de consultar al modelo valida las alternativas y el objetivo. Un modelo decide iniciar una opción, descartar todo el grupo o esperar. Los títulos y el orden de Stitch son indicios. Una alternativa rechazada por duplicación queda fuera de los inicios. El worker revalida la decisión antes de actuar y respeta las propuestas que comparten sugerencias.
3. **Revisión.** Para un PR se comprueba la asociación exacta con la tarea y se evalúan el diff, los cambios concurrentes en `develop` y los hallazgos actuales. Un defecto permite pedir una corrección en la misma tarea. El worker espera otro commit para volver a evaluar. Un resultado informativo sin PR puede resolverse si el modelo verifica el resumen de finalización.
4. **Cierre.** El worker espera que GitHub confirme la integración y resuelve las sugerencias en Stitch. Si el modelo identifica trabajo obsoleto, cierra únicamente el PR verificado, archiva la tarea terminada y descarta sus sugerencias con el `etag` vigente. Si sigue en ejecución, pide a Stitch que la detenga y conserva el turno hasta observar un estado final. El panel identifica las detenciones pendientes. Se conserva el historial.
5. **Siguiente vuelta.** Cuando no quedan propuestas, pedidos, tareas, reparaciones, PRs ni sincronizaciones pendientes para ese objetivo, se vuelve a leer el inventario y se pide una nueva generación solo para ese objetivo. Una ejecución activa o un envío sin confirmar impiden repetir el pedido. Las vueltas sin progreso esperan 5, 10, 20, 40 y hasta 60 minutos. Solo el valor numérico `health = 3` equivale a **Great**. Ahí se termina el trabajo iniciado y se sigue observando el objetivo. Si baja la puntuación, se reanuda el ciclo. La programación propia de Google sigue siendo independiente.

El turno de selección rota entre repositorios y persiste tras reinicios. Cada sondeo permite una nueva consulta de selección. Recuperar respuestas de Claude no consume ese turno. Los pedidos explícitos en cola conservan prioridad. Una entrega ambigua se guarda antes de volver a consultar al proveedor. El worker evita duplicar envíos cuando desconoce el resultado.

En proyectos sin rutina, si Astra rechaza una selección con HTTP 429, un sondeo posterior puede evaluar la propuesta actual con Fable cuando está configurado y tiene cupo. El worker vuelve a verificar la propuesta y reserva otra consulta dentro del mismo presupuesto. Durante la espera de Astra, las selecciones y revisiones de Loop pueden usar Fable. El panel muestra el estado HTTP observado aunque falten los contadores del proveedor.

#### Cuotas y gasto

Abrí **Loops → Configuración → Límites**. **Automatización de Loops** muestra cuántos pedidos se reservaron por proyecto y por operación, los errores, los envíos sin confirmar, el saldo disponible y la próxima liberación de cupo cuando se agota. El límite inicial es **48 pedidos en las últimas 24 horas** entre todos los proyectos. Cero suspende nuevos gastos. El cupo se libera a medida que vence cada reserva. Al migrar, se incorporan los registros identificables del último día. Las facturas anteriores pueden incluir otras consultas.

Cada intento directo del worker de selección, alcance, revisión, corrección o segunda opinión cuenta antes de salir, incluso si falla o se pierde la respuesta. El límite mide pedidos, no dinero ni tokens. Una respuesta HTTP 429 impone una espera compartida por credencial de al menos cinco minutos. Un rechazo explícito de Stitch por exceso de pedidos permite volver a verificar el inicio al cabo de cinco minutos.

Si queda una sola consulta, el worker aplica su decisión después de revalidar el estado de Stitch y las pausas. Cuando hay pocas consultas disponibles, alterna la prioridad entre selección y revisión. Al agotar el cupo de API se interrumpen los pedidos directos, incluidas las correcciones y las selecciones por clave. Las rutinas de Claude Code pueden continuar.

**Cuotas de las API** muestra las últimas lecturas de las respuestas normales a GitHub REST y GraphQL, OpenAI, Anthropic, Stitch y las rutinas de Claude Code cuando están disponibles. Se indica la hora y, si el proveedor la informa, la renovación. Las lecturas se reinician con el proceso. Las cuotas varían por modelo y credencial. **Cupo no disponible** significa que el servicio carece del dato. El panel no hace llamadas pagas para obtenerlo. Las sesiones de lotes, los trabajos nativos de Stitch y los límites de la cuenta de Codex se contabilizan por separado.

Referencias de los proveedores para [GitHub](https://docs.github.com/en/rest/rate-limit/rate-limit), [OpenAI](https://developers.openai.com/api/docs/guides/rate-limits), [Anthropic](https://platform.claude.com/docs/en/api/rate-limits) y [Stitch Loop](https://stitch.google.com/loop/docs/api-reference).

#### Rutinas de selección y revisión de Loop

Cada repositorio tiene un disparador API de [Claude Code](https://code.claude.com/docs/en/routines#usage-and-limits) asociado a ese único repositorio. Las sesiones consumen la suscripción y están sujetas a los límites y ajustes de facturación de la cuenta. El token del disparador solo inicia sesiones de esa rutina. Guardalo en Dokploy. No configures un horario ni un segundo disparador por evento de GitHub.

- Para una rutina exclusiva usá `bun --no-env-file tools/batch-routine.ts bookmark-save --loop`. Configurá `BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_ID` y `BOOKMARK_SAVE_LOOP_REVIEW_ROUTINE_TOKEN`. Para el orquestador usá el prefijo `STITCH_ORCHESTRATOR` sin habilitar lotes.
- Para extender una rutina de integración Opus usá `bun --no-env-file tools/batch-routine.ts asaichi-coffee --with-loop`. Agregá el proyecto a `STITCH_LOOP_OPUS_REPOS`, separado por comas. Se usa el par existente `<PROYECTO>_OPUS_ROUTINE_ID` y `<PROYECTO>_OPUS_ROUTINE_TOKEN`. El modelo se fija en Claude. Una configuración incompleta impide el envío y no deriva la revisión a la API paga.
- El modo `loop-select` usa la misma rutina incluso con saldo de API. Actualizá las instrucciones de Claude antes de desplegar el worker. El pedido incluye objetivos, trabajo relacionado y alternativas numeradas con su evaluación local. El worker omite contextos con indicios de secretos. Claude devuelve `start`, `discard` o `defer` en un commit vacío de `claude/select-<id>`. El motivo debe ser genérico porque queda en el repositorio. La rutina no tiene que acceder a Stitch.
- El worker verifica el pedido, la sesión y el padre del commit. Solo usa decisiones para el mismo grupo de propuestas, evidencia, versiones de sugerencias y objetivos. Vuelve a validar las alternativas en Stitch antes de actuar. No reenvía una entrega incierta ni deriva los fallos a una API paga. Con cero saldo de API, los proyectos con la rutina configurada también pueden pedir alternativas y nuevos análisis a Stitch. Siguen vigentes las pausas y el límite de tareas.
- Las revisiones completas con la suscripción tienen hasta cuatro sesiones simultáneas por proyecto y doce en total. El worker recupera cada sesión por separado tras un reinicio. Un resultado sin veredicto queda en espera sin ocupar un turno. Cada proyecto conserva el orden de las operaciones sobre GitHub.
- Si solo cambia la punta de `develop`, el worker renueva como máximo una aprobación por proyecto y sondeo. Espera a que termine el lote en curso y da hasta cinco minutos a la primera revisión pendiente antes de iniciar otra para la misma base. Los cambios de código, requisitos o hallazgos conservan sus turnos en paralelo. Cada integración exige la aprobación de los commits actuales.
- Los disparos de selección y revisión registrados en la última hora cuentan para los límites de Claude de 30 por rutina y 100 por cuenta. Claude también contabiliza los disparos de otros clientes y puede rechazarlos antes. Una corrección del texto de cierre de Stitch por sí sola no dispara otra revisión. Un cambio de commit, de la punta de develop o de hallazgos relevantes requiere otra decisión.
- El worker guarda la reserva en SQLite antes de llamar a Claude. Recupera la sesión tras un reinicio, reintenta un rechazo explícito con espera y conserva los envíos inciertos sin repetirlos. Comprueba la sesión, el PR, el commit y el padre del commit vacío. Guarda el primer resultado válido. Toda aprobación queda atada a la base y al commit exactos. Una espera confirmada del protocolo anterior admite una sola reevaluación autónoma por evidencia. No se repiten los pedidos en curso ni los envíos inciertos. La aprobación cubre el alcance del mismo parche y puede cubrir una opinión sobre los mismos comentarios inconclusos que ya existían al enviar el pedido. Se conservan los controles de GitHub, las validaciones independientes y el CI.
- En la revisión completa Claude decide si avanzar, pedir a Stitch una reparación concreta en la misma tarea o cerrar una propuesta duplicada, obsoleta o inviable con justificación. Solo el worker puede cerrar el PR y únicamente después de revalidar la tarea, las ramas, los hallazgos y el commit exacto. Las consultas de alcance y segunda opinión nunca permiten cerrar. Los cambios protegidos se devuelven a Stitch para acotar el alcance. Una inspección por tamaño solo puede dar lugar a reducción o descarte.
- El worker retoma las esperas automáticas de una sola fuente sin integración activa. Si se aprueba la recuperación, libera la reserva una vez por commit para volver a pasar por la cola ordinaria. Si la revisión vuelve a vencer sin un defecto confirmado, espera nueva evidencia antes de pedir cambios a Stitch. Las pausas del operador, los cierres inciertos y las integraciones activas permanecen reservados.
- **Pull requests** distingue revisiones en cola, sesiones en curso y bloqueos. El límite de API sigue vigente para todas las consultas directas, incluidas las selecciones y revisiones sin rutina. En el campo de API, cero impide cualquier gasto nuevo por esa vía.

#### Respaldo de revisiones con la suscripción de ChatGPT

Cuando Claude rechaza el disparo con HTTP 429 o se llena el cupo horario, la PC puede tomar una revisión de PR o una consulta de alcance de los cuatro proyectos de lotes, `bookmark-save` y `stitch-orchestrator`. La selección, los lotes y las opiniones independientes conservan sus reglas. Si Claude ya aceptó el pedido, hay una respuesta incierta o solo faltan turnos simultáneos, el worker espera. Nunca se inicia otra revisión por una demora.

La PC consulta al worker por SSH cada 30 segundos mientras está libre. Antes de reservar el trabajo, el worker vuelve a verificar las pausas, el PR, la base, la punta y el resumen criptográfico del parche. La reserva es exclusiva. Si la PC está desconectada y nadie lo tomó, se puede reintentar con Claude. Tras la reserva se permite reenviar el mismo resultado, nunca repetir la inferencia. Una respuesta perdida o inválida queda bloqueada. Una aprobación también cubre el alcance del mismo parche. El worker verifica de nuevo la tarea y los controles habituales antes de actuar.

El servicio usa una sola sesión a la vez de Codex CLI con [inicio de sesión de ChatGPT](https://learn.chatgpt.com/docs/auth). Ejecuta una revisión estática en un directorio temporal sin claves de API. Recibe solo el contexto de la tarea y los parches verificados. Las credenciales de ChatGPT permanecen en la PC. Rigen los límites y ajustes de consumo de la cuenta. El cupo de API del panel se mantiene aparte.

Con Bun, Codex y el acceso SSH del [servicio de CI](tools/pc-ci/) ya configurados, instalá desde el commit verificado después de desplegar el worker.

```sh
codex login status
dest="$HOME/.local/share/stitch-codex"
install -d -m 700 "$dest" "$dest/tools" "$dest/src"
install -m 600 tools/codex-fallback.ts "$dest/tools/"
install -m 600 src/review-cli.ts "$dest/src/"
install -m 644 tools/stitch-codex.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now stitch-codex.service
journalctl --user -u stitch-codex.service -n 10 --no-pager
```

Confirmá que el inicio de sesión indique `Logged in using ChatGPT`. El servicio registra `idle` si la cola está vacía y `confirmed` al guardar un veredicto. Para desactivarlo, esperá a que termine el trabajo en curso y ejecutá `systemctl --user disable --now stitch-codex.service`. Conservá las reservas existentes.

#### PRs de Loop

El worker revisa como máximo dos candidatos del orquestador cada 30 segundos y prioriza los que llevan más tiempo sin comprobar. Revalida las lecturas REST con GitHub antes de reutilizarlas. Si se agota el cupo REST, respeta el plazo de GitHub y mantiene independientes las consultas del panel por GraphQL y la sincronización de Stitch.

El worker identifica los PRs por el enlace inequívoco de una tarea completada del workspace. Exige que las sincronizaciones de GitHub y Stitch tengan menos de 15 minutos y no registren errores. Solo entran PRs abiertos del mismo repositorio, de `stitch/` a `develop`, sin borrador, conflicto, rechazo ni cambios solicitados. Se mantienen las protecciones de archivos, los límites y las inspecciones obligatorias. Si Astra responde `uncertain` al evaluar el alcance, el worker solicita una segunda opinión con el mismo diff y vuelve a validar ambos commits. Un resultado explícito `manual` sigue bloqueando el cambio.

- **Proyectos con lotes.** Una revisión inconclusa del commit actual o un pedido confirmado a Codex sin respuesta al cabo de una hora admite una reevaluación automática con Astra y Opus. Se aplican los cupos, las rutinas, la validación independiente y el CI habituales. Si la reevaluación automática se aprobó y terminó integrada, durante 30 días los nuevos lotes de PRs de Loop en modo GitHub priorizan Astra para el mismo proyecto, nivel y revisor que quedó en duda. Los ajustes del selector se conservan.
- **Orquestador.** La rutina configurada o Astra evalúa el alcance contra la punta actual de `develop`. Si la base del PR quedó atrás, el worker solicita a GitHub que actualice la rama del PR con `develop`, con el SHA esperado y sin forzar. Se permite una actualización cada cinco minutos. El nuevo commit necesita su propia evaluación, revisión y CI. El worker pide `@codex review` una vez por PR y SHA. Si Codex comenta sin hallazgos en línea o no responde al cabo de una hora a un pedido confirmado, se admite una opinión independiente de la rutina configurada, Fable o Astra sobre los parches del PR y los cambios concurrentes en esas rutas. Se guarda el veredicto por PR, SHA y base en `orchestrator_opinions`. Un rechazo, un hallazgo o una revisión pendiente impiden integrar. Para `biome.json` solo se permiten cambios de globales de los scripts de interfaz.
- **Merge del orquestador.** El worker comprueba los resultados de `Verify` y `Build and smoke test container` en las ejecuciones de PR de la base y el commit actuales. El worker vuelve a comprobar cada minuto las ejecuciones en curso. Un job omitido, fallido o ausente impide el merge. El worker comprueba cada cinco minutos si ya existe una ejecución válida para ese commit. El worker comprueba de nuevo la revisión, la rama y el estado de GitHub antes del merge con el SHA esperado. Un envío sin confirmar queda reservado en `orchestrator_merges`. No se reenvía automáticamente. El despliegue a Dokploy sigue siendo manual.

- **Apps sin lotes.** El permiso se limita a la tarea y al PR verificados. Si GitHub muestra una base anterior, el worker confirma que sea un ancestro de la punta actual de `develop` y evalúa el diff y los cambios concurrentes contra esa punta. Una base divergente o sin verificar detiene el proceso. La integración requiere dictamen favorable, el commit revisado, la base vigente y un estado limpio en GitHub. Se comprueban las ejecuciones de PR y sus trabajos, los controles por commit y los estados externos. Se permite la ausencia de CI solo con inventarios completos y vacíos, sin flujo configurado y sin revisión obligatoria pendiente. Si al token le falta lectura REST de checks o estados, el worker solo puede confirmar la ausencia de CI con el catálogo y las ejecuciones vacíos y el resumen de GitHub sin controles ni estados en el commit exacto del PR. Valida de nuevo el repositorio, las ramas, los commits y el estado de integración. Un fallo, una omisión o datos incompletos mantienen la espera. El worker no concede permisos de release a las apps importadas.

#### Prevención de regresiones en las reparaciones

Cuando la revisión de un PR de Loop detecta un defecto o el CI individual confirma un job fallido, Stitch recibe el pedido de corregirlo en la misma rama y dejar un control automático que falle con el defecto y pase con la solución. Los pedidos que solo reducen el alcance o resuelven un conflicto quedan fuera de este paso.

El worker compara las aserciones y reglas del parche con las que ya tenía el commit rechazado. Reconoce aserciones en pruebas de JavaScript, TypeScript y Python, reglas de Biome o ESLint con nivel de error en archivos JSON permitidos y validadores de JavaScript o TypeScript que fallan según una condición. La revisión comprueba que el control cubra el diagnóstico y forme parte de las verificaciones habituales. El worker analiza el diff sin ejecutar código del PR y mantiene los controles de CI del proyecto.

Si solo cambia la documentación o falta un control reconocible, el worker pide la prueba o regla una vez más. Después espera otro commit sin autorizar el merge ni la integración por lote. El requisito se conserva en SQLite para la misma tarea, solución y PR aunque cambie la base o se reinicie el worker. Al actualizar las rutinas de Claude, usá las [instrucciones de revisión](tools/loop-review-routine.md) que incluyen `context.regression`.

### Importar y gestionar apps de Loops

En [Loops](https://stitch.franprince.dev/dashboard#loops), abrí **Gestionar apps** para ver las apps agrupadas en **Importadas**, **Disponibles**, **Configuradas en el servidor** y **No disponibles** (ambiguas o en pausa). Para sumar proyectos, marcá hasta 50 apps disponibles y confirmá la selección. El panel consulta los workspaces de Stitch con un único repositorio compatible de `franprince`. Antes de guardar, el servidor vuelve a comprobar cada workspace y su rama base. Si cambia la selección disponible, volvé a consultar el catálogo.

Las apps importadas se guardan en `loop_imports` en SQLite y actualizan Loops y Pull requests sin redesplegar. Podés quitar cualquier app importada desde el mismo diálogo con **Quitar** y confirmación en línea, incluso si ya no figura en el catálogo remoto de Stitch. Quitarla del panel no modifica Stitch, cancela los pedidos locales pendientes en `loop_orders`, la excluye de Loops y Pull requests sin reiniciar y cierra su pausa individual en SQLite salvo si el proyecto sigue habilitado en `ENABLED_REPOS` (la pausa global siempre se conserva).

Las apps con workspace configurado en el servidor y el propio `stitch-orchestrator` figuran en **Configuradas en el servidor** y no se pueden quitar desde el panel. La configuración explícita del servidor tiene prioridad. Las listas `ENABLED_REPOS`, `BATCH_REPOS` y `RELEASE_REPOS` se conservan. El alta de lotes y releases sigue su procedimiento habitual.

Si la rama base del workspace está vacía o es distinta de `develop`, la app importada queda en **Solo lectura** hasta que Stitch confirme `develop`. Para ver los PRs, la credencial de GitHub del worker necesita acceso al repositorio. Si falta ese acceso, el panel sigue mostrando los datos de Loops.

### Loops del panel privado

Abrí [Loops](https://stitch.franprince.dev/dashboard#loops) y seleccioná un proyecto o un objetivo. El catálogo de loops incluye los proyectos habilitados con workspace y al propio `stitch-orchestrator`. Para este último se busca una única coincidencia por repositorio en Google, o se usa `STITCH_ORCHESTRATOR_STITCH_WORKSPACE` si ya está configurado. El panel consulta GitHub para el historial de Loops y las listas de PRs.

- **Pendientes** muestra también las sugerencias activas **Sin solución**. Podés abrirlas en Stitch. Cuando Stitch publica una solución disponible, el panel la incorpora a la misma sugerencia y el worker puede evaluarla en modo automático. Solo las sugerencias con solución se pueden seleccionar. Se puede elegir una alternativa al confirmar. Seleccionar todas incluye los resultados filtrados, hasta 50 por operación. Podés iniciar una selección manualmente en ambos modos. Cada inicio consume cupo de Stitch.
- **En curso** incluye solicitudes locales y tareas de Google. Se puede quitar una solicitud mientras espera en la cola local. Configuración permite elegir de 1 a 20 tareas simultáneas entre todos los proyectos. El valor inicial es 5. Las tareas bloqueadas, en espera de respuesta, en cola de Stitch y los envíos sin confirmar ocupan turno. El límite controla nuevos envíos automáticos y manuales y es independiente de las sesiones de Claude. Las pausas completas también detienen la consulta y los envíos del proyecto.
- **Por revisar** muestra tareas completadas con un único PR abierto y fuera de borrador, según la última sincronización válida de GitHub. Buscá por el título de la sugerencia activa, el de la tarea o el número de PR.
- **Historial** muestra los demás resultados y enlaces a PRs. El botón Archivar previsualiza hasta 50 tareas de la selección actual. Solo se admiten tareas cerradas o canceladas sin PR, o tareas finalizadas cuyo único PR aparece cerrado o integrado en la sincronización de GitHub de los últimos 15 minutos. Una tarea completada puede tener un PR todavía abierto. En Archivadas podés restaurarlas. Si se reabre el PR, cambia el estado de la tarea o falta información fiable, vuelve a mostrarse. El archivo es local y conserva los registros que evitan duplicados.

En **Pendientes → Asesor de tareas**, filtrá por **Sugeridas** para elegir trabajo nuevo. El panel muestra primero la alternativa con mejor recomendación y usa el orden de Stitch para desempatar. Cada sugerencia se cuenta una vez. Al cambiar de solución en la confirmación, podés ver su motivo y el PR relacionado.

- **Sugerida** indica riesgo bajo o medio, sin coincidencias de título ni trabajo activo conocido para el objetivo.
- **Revisar** señala trabajo relacionado, un intento fallido o sin integración confirmada, riesgo alto o desconocido, una pausa o datos insuficientes. Las sincronizaciones de Stitch y GitHub deben tener menos de 15 minutos.
- **Descartar** señala una posible repetición. El título coincide con una tarea pendiente o en curso, o con un PR de Stitch abierto o integrado en `develop`, directamente o por la tarea que lo generó. El panel reconoce los PRs integrados por lote para la misma revisión.

El asesor usa reglas locales sobre los datos del proyecto. Compara títulos completos sin distinguir mayúsculas ni espacios repetidos. El asesor no inspecciona el código. El modelo recibe su recomendación junto con el contexto de la tarea. Siempre podés revisar el alcance y elegir otra solución. Si cambia la recomendación al actualizar, se quita esa selección para que puedas revisarla.

El panel consulta `GET /dashboard/loops` con sesión y cambia la cola, el límite y el archivo por `POST` con origen y CSRF. SQLite conserva los pedidos y ajustes, las decisiones y efectos remotos en `loop_decisions` y `loop_effects`, y las reservas de cupo en `loop_model_calls`. El proceso consulta Google al arrancar y cada cinco minutos en reposo. Con sugerencias, tareas en curso o PRs asociados a sugerencias activas, vuelve a consultar al minuto. La pestaña visible consulta el inventario cada 20 segundos. **Actualizar loops** solicita una sincronización de Stitch y GitHub y consulta el avance cada cuatro segundos. El panel avisa si los datos de Stitch superan los seis minutos. Enviar un pedido adelanta la consulta. Antes del envío valida el repositorio, la rama `develop`, la versión de la solución y las tareas de la sugerencia. Registra la reserva antes del POST. Ante un resultado incierto consulta las tareas en ciclos posteriores sin repetir el POST.

En v2alpha, el filtro `insight_ids` funciona en `tasks` y devuelve HTTP 400 en `assessments`. Cuando hay sugerencias activas, el panel recorre las páginas de soluciones y comprueba sus asociaciones localmente. Al iniciar o recuperar la sincronización, el registro `Stitch Loop sync` indica los totales de objetivos, sugerencias sin solución, soluciones y tareas del proyecto.

La API v2alpha acepta `POST /workspaces/{workspace}/tasks` con `{"assessment":"ID_CORTO"}`. La ruta completa del assessment devolvió HTTP 400 en la prueba. Los campos de asociación de la tarea pueden venir como IDs o como nombres de recurso. Se comprueban solución, sugerencia y loop. Para probar sin servicios externos usá `bun --no-env-file test src/loops.test.ts src/dashboard.test.ts` y `bun run preview`.

## Panel privado

https://stitch.franprince.dev/dashboard usa OAuth de GitHub sin solicitar permisos sobre repositorios. Registrar https://stitch.franprince.dev/dashboard/callback y configurar GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET y DASHBOARD_OWNER_ID con el ID numérico de GitHub del único usuario admitido. La aplicación comprueba el ID y descarta el token de acceso. Reiniciar el worker invalida las sesiones. Reemplazar solo la UI las conserva. La cookie es privada, Secure y HttpOnly y vence a las 12 horas. Los POST validan el origen exacto y las acciones requieren CSRF de sesión.

El panel importa PRs stitch/ de GitHub al iniciar y cada minuto con Loops habilitado (cada cinco minutos sin Loops), incluidos los que esperan un cambio de base a develop. Las tarjetas de Pull requests filtran ambas listas. Las métricas se superponen y la definición de cada una se puede consultar en el panel. Las revisiones fuera del orquestador que no quedan registradas en GitHub no son observables. La acción Crear release usa RELEASE_REPOS y la misma cola de producción que la CLI.

### Cómo leer el flujo

- **Resumen**, **Loops**, **Pull requests** y **Releases** comparten el filtro de proyectos. La selección se conserva al cambiar de pestaña y al actualizar los datos. Si el proyecto elegido carece de workspace, Loops lo indica.
- **Resumen → Actividad por proyecto** muestra cada proyecto, incluso si tiene los lotes desactivados. El nombre abre sus PRs abiertos. Elegí **Loops** para consultar los objetivos óptimos, bloqueos y tareas. **Revisión y CI** abre el lote actual o la cola correspondiente. **Última publicación** lleva a la release o al estado del despliegue directo. **Global** abre los límites compartidos de tareas, lotes y revisiones.
- Los contadores de **Elegibles**, **En curso**, **Bloqueados** y **Manuales** abren la cola correspondiente. El total abarca todos los proyectos seleccionados y cada fila permite consultar un proyecto. Los filtros y la paginación del mapa inferior conservan esos totales. Revisá los avisos de pausa, error o datos sin actualizar antes de tomar una decisión.
- **PRs con acciones de lote** reúne los PRs que admiten **Desbloquear en lote**. Puede incluir conflictos de PRs elegibles. Algunos bloqueados solo esperan una comprobación automática. Las **integraciones abiertas** son PRs de solo lectura del worker que cuentan además de sus fuentes. Ambos grupos se pueden consultar desde **Pull requests → Filtros → Estado del PR**.
- **Ver mapa** lleva al **Mapa de lotes** debajo del resumen. Cada PR de origen aparece una sola vez, en su lote más reciente. Si parte de un lote pasó a otros intentos, la fila indica cuántos PRs siguen allí. Al abrirla se ve el lote completo. Para ver intentos anteriores, buscá el código del lote, elegí **Filtros → Estado del lote → Reemplazado** o abrí el detalle del PR. Todas las sesiones siguen contando para el cupo.
- Abrí una fila para ampliar el mapa. Elegí un PR para seguir su recorrido y ver el commit y el criterio de revisión. Tocá el mismo PR para volver al criterio del lote. El detalle incluye las pausas y vínculos a los reintentos. Al cerrar volvés a la misma lista con sus filtros. Los números de PR de la vista compacta abren GitHub.
- La **clasificación** se calcula por PR. El borde punteado indica una estimación con los metadatos de GitHub. Al iniciar una revisión se registra la clasificación con el diff del worker. En lotes históricos se reconstruye si se guardaron los datos necesarios.
- El ícono junto al revisor identifica a Codex, Claude u OpenAI. **Mixto** indica que los PRs del lote tienen distintos revisores.
- Los filtros de **revisor principal** y **veredicto** usan la decisión individual si hay revisión por GitHub o CLI. En los demás lotes usan la rutina y su resultado. En el detalle podés ver si intervino Opus. Un bloqueo confirmado cuenta como revisión. El CI, las pausas y las decisiones de GitHub se muestran por separado.
- En **Lotes → Por proyecto** se ven los turnos globales aunque filtres el mapa. Abrí un lote para ver su progreso o elegí la cantidad de PRs elegibles de un proyecto para consultar sus motivos.
- **¿Por qué quedan turnos libres?** Cada proyecto puede ocupar uno. Si los 14 PRs elegibles pertenecen a dos proyectos que ya están trabajando, solo se usan 2 de los 4 turnos. El CI de respaldo en la PC libera el turno global, aunque el proyecto puede seguir esperando al PR original. El panel indica el límite de esa espera y el plazo para agrupar un PR cuando se conocen. El worker comprueba de nuevo las condiciones antes de iniciar un lote.
- En **Pull requests → Sin integrar**, elegí **Elegibles**, **En curso**, **Bloqueados**, **Manuales** o **Cerrados**. La columna **Procesamiento** explica la situación de cada versión y qué falta para que avance. Un PR elegible puede esperar un lugar libre, un lote compatible o el plazo para revisarlo solo. Un PR manual requiere intervención para integrarlo.
- Combiná el estado de procesamiento con el proyecto, los filtros y la búsqueda por motivo, por ejemplo `scripts` o `1250`. Usá `#270` para buscar un número exacto. La clasificación usa la última sincronización de GitHub y los controles del worker. El worker vuelve a comprobar el commit, los archivos y el CI antes del envío.
- En **Sin lote** aparecen los PRs abiertos sin un lote para su SHA actual. La lista incluye borradores y destinos fuera del flujo automático.
- **Pull requests** abre **Sin integrar**, que incluye los PRs cerrados sin merge. Los descartados desde el panel se consultan con el filtro **Cerrados**. **Integrados** reúne los PRs que GitHub marca como integrados y los que se integraron por lote con el mismo SHA. También podés abrir esta lista desde el contador de PRs integrados de **Resumen**.
- Para los PRs fuera del flujo automático, elegí `stitch-orchestrator` en **Pull requests** o **Resumen → Sin lote**. En la fila o el detalle del PR, elegí **Pedir a Codex**, comprobá el commit y confirmá con **Pedir revisión**. Se publica `@codex review` en GitHub y se usa el cupo de Codex. El pedido deja el PR abierto, sin crear lotes, ramas ni releases.
- La revisión del orquestador requiere un PR abierto de `stitch/` del mismo repo hacia `develop`, sin borrador, rechazo ni auto-merge activo. Admite conflictos. Se respetan las pausas y se vuelve a verificar la punta antes del comentario. **Ver solicitud** abre el comentario enviado. El resultado del bot para el mismo SHA aparece en la siguiente sincronización. Si cambia el commit, **Anterior** conserva el enlace al pedido previo y podés pedir otra revisión para la nueva versión. Si el envío queda sin confirmar, revisá GitHub antes de intervenir. El panel no repite el pedido para ese SHA.
- Para integrar manualmente un PR de `stitch-orchestrator` fuera del flujo automático, buscá **Sin hallazgos** o **Aprobado** debajo del título del PR. Podés usar **Filtros → Veredicto → Revisión OK**. Elegí **Mergear** en la fila o el detalle, verificá el PR y el commit y pulsá **Confirmar merge**. El panel comprueba de nuevo el veredicto de Codex para ese SHA y exige que GitHub permita el merge sin conflictos ni controles pendientes. Si GitHub confirma la integración en `develop` con un commit de merge, el PR pasa a **Integrados**. La operación es manual, sin reintentos automáticos ni despliegue.
- **Filtros → Estado del PR → Con conflictos** muestra los PRs abiertos para los que GitHub informó un conflicto con la base en la última sincronización. También está disponible en **Sin lote**. El estado puede cambiar con la base aunque el SHA del PR siga igual. La clasificación y el veredicto del lote conservan los datos de ese intento.
- **Nueva revisión** da prioridad a un PR desde la lista o el detalle del PR o lote. Puede compartir lote con otros PRs compatibles. Verificá el commit y elegí **Encolar revisión**. El pedido queda en SQLite y despierta al worker. Omite el plazo de agrupación automática. Respeta pausas, turnos, cupos y releases en curso. Cada envío consume una sesión y puede terminar en una integración en `develop` si pasa los controles habituales.
- El botón se habilita para PRs abiertos de proyectos con lotes activos, sin rechazo ni borrador y con destino `develop`. Se oculta si los datos de GitHub indican que el cambio está fuera del alcance permitido. Permite repetir un fallo recuperable, incluso después de la recuperación automática. No duplica revisiones pendientes ni reemplaza sesiones inciertas o inspecciones obligatorias. Antes de enviar, el worker vuelve a validar el PR y el SHA solicitados en GitHub. Si cambió el commit, el pedido no se traslada al nuevo.
- La columna **Lote y acciones** indica los demás PRs del lote y el PR de integración. La búsqueda y los filtros comunes se conservan al cambiar de lista. Cada contador muestra las coincidencias de su lista. Las curvas agrupan los PRs actuales por su última actualización durante 14 días en Buenos Aires.
- En **Releases** se ven la última solicitud y el historial de hasta 12 solicitudes por proyecto. **Crear release** solo permite elegir proyectos de `RELEASE_REPOS` que estén activos. La publicación de `develop` a `main` tiene su propio PR y sus propios controles.
- En **Resumen** y **Releases**, las tarjetas de `stitch-orchestrator` y `bookmark-save` muestran el modo de despliegue de Dokploy, la rama, el resultado del último intento y su hora de inicio en Buenos Aires. Son de solo lectura. **Sin datos** indica que falta información confiable. **Sin actualizar** identifica el último estado conocido si pasaron tres minutos sin una consulta nueva. [Configuración del recolector](tools/deployments/README.md).
- El panel consulta la copia local cada minuto mediante `GET /dashboard/data`, con la misma sesión privada. **Sincronizado** muestra la última importación de GitHub del proyecto más atrasado entre los seleccionados que siguen activos. Los proyectos con pausa completa se cuentan aparte. Si todos están en pausa, aparece **Sincronización en pausa**. En **Worker → Sincronización con GitHub** podés ver la hora de cada proyecto, incluso durante una pausa.

Para probar la interfaz en [localhost](http://127.0.0.1:3181/dashboard), ejecutá `bun run preview`. Usa datos de ejemplo en memoria, sin OAuth, sin consultas a GitHub y sin iniciar el worker. Las releases se simulan hasta que se cierra el proceso. La demo queda fuera de la imagen de producción.

### Resolver conflictos con develop

En **Pull requests → Filtros → Estado del PR → Con conflictos**, abrí **Resolver conflictos** en la fila o en el detalle. La acción admite PRs de `stitch/` del mismo proyecto hacia `develop`, incluido el propio orquestador. Se respetan las pausas, los archivos protegidos, las inspecciones y las revisiones pendientes del worker.

Tanto en la resolución individual como en **Desbloquear en lote**, el panel consulta el último commit de `develop` directamente en la rama. Si GitHub muestra una base anterior en el PR, el panel comprueba que pertenezca al historial de `develop`. Si la rama avanza después de generar la propuesta, pedí una nueva. En **Resultado por PR** podés consultar el motivo de cada bloqueo y abrir el PR en GitHub.

1. Elegí el modelo y autorizá el envío y la facturación por API. **Generar propuesta** consulta el catálogo del proveedor en ese momento y elige la versión estable más alta disponible de la familia. Si falla la consulta o la respuesta corresponde a otro modelo, se detiene el pedido.
2. Revisá los dos lados de cada conflicto, la propuesta, el modelo usado y los commits. Podés cerrar el diálogo y volver desde **Ver propuesta**. La propuesta se guarda en memoria durante 15 minutos desde el pedido y se pierde al reiniciar el servidor. **Descartar propuesta** permite elegir otro modelo.
3. **Aplicar al PR** agrega un commit a la rama de origen con el SHA actual del PR y el de `develop` como padres. El panel vuelve a verificar el PR, ambas puntas y el contenido del candidato antes de actualizar la rama sin forzar. Si la actualización queda sin confirmar, revisá GitHub. El nuevo SHA requiere las revisiones y los controles habituales. Tras resolver el conflicto, los PRs de Loop habilitados vuelven a la revisión automática.

| Familias                   | Clave del servidor  | Catálogo                                                                                       |
| -------------------------- | ------------------- | ---------------------------------------------------------------------------------------------- |
| Haiku, Opus, Sonnet, Fable | `ANTHROPIC_API_KEY` | [Modelos de Anthropic](https://platform.claude.com/docs/en/api/models/list)                    |
| Astra, Luna, Terra         | `OPENAI_API_KEY`    | [Modelos de OpenAI](https://developers.openai.com/api/reference/resources/models/methods/list) |

Para Astra también sirve la clave específica del proyecto si falta la global. Las claves habilitan las opciones de cada proveedor. El acceso efectivo depende de la cuenta. La facturación es independiente de las suscripciones y del cupo de sesiones de los lotes. El selector de revisiones del proyecto conserva sus valores.

El servidor necesita Git y permiso de escritura de contenido en la rama del PR. La imagen Docker incluye Git. Se usan árboles y archivos de GitHub identificados por SHA. `git merge-file` combina los cambios compatibles en un directorio temporal. El modelo recibe las rutas, los bloques en conflicto y hasta 12 líneas de contexto por lado. Solo puede proponer reemplazos para esos bloques. Los conflictos de borrado contra edición, rutas renombradas, binarios, archivos en conflicto de más de 128 KiB y comparaciones incompletas quedan para resolución manual.

En `bun run preview`, probá #207 del orquestador o #264 de Spoty. La propuesta y la actualización son simuladas.

## Modelo de revisión por lote

### Piloto de Codex Cloud y Claude por GitHub

Para revisar el propio orquestador se usa el comando de Codex en GitHub, automático para PRs de Loop elegibles y manual para el resto. Requiere la integración de Codex en el repo y permiso del token para comentar en sus PRs. El merge requiere además permiso para integrar en `develop` y la automatización necesita lectura de Actions. Ninguna de las dos acciones necesita las rutinas de Claude ni la configuración de lotes que se describe a continuación. Mantené `stitch-orchestrator` fuera de `ENABLED_REPOS`, `BATCH_REPOS` y `RELEASE_REPOS`.

La opción por proyecto `NIHONGO_RENSHUU_REVIEW_MODE=github` usa la API de GitHub y rutinas remotas de Claude. El servidor no necesita las CLI. La opción queda desactivada por defecto. Para comprobar la política predeterminada sin publicar nada, ejecutá en local `bun --no-env-file run review:cloud nihongo-renshuu 274 271`. El diagnóstico solo hace GET a GitHub y requiere `gh` autenticado en tu equipo.

El worker solo escribe `@codex review` cuando el clasificador elige Codex y todavía falta una review del bot para ese SHA. Por defecto Haiku revisa los cambios simples. También se tienen en cuenta los comentarios existentes de Codex para ese SHA cuando se selecciona otro revisor. Opus comprueba las propuestas de bloqueo. El panel distingue el revisor principal, el resultado de GitHub y la integración.

Consultá la [configuración y el protocolo de las rutinas](tools/cloud-review.md) antes de activarlo. Es importante desactivar las revisiones automáticas de Codex en GitHub para que los eventos del repositorio no disparen revisiones adicionales.

### Selector de modelos

En **Worker → Selector de modelos**, elegí el proyecto. Cada modo de revisión del proyecto conserva sus propios ajustes en SQLite. **Guardar** afecta los próximos lotes y no cambia el modo activo. Cada intento guarda una copia de su configuración sin secretos. Si otro operador guardó cambios mientras editabas, actualizá el panel antes de volver a guardar.

| Decisión      | Valor inicial | Criterio                                                                                                                                               |
| ------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PR simple     | Haiku         | Solo estilos, textos o cambios mecánicos reconocidos en el parche                                                                                      |
| PR estándar   | Codex         | Lógica o pruebas sin indicadores de complejidad                                                                                                        |
| PR complejo   | Codex         | Umbral de tamaño, cambios concurrentes en las mismas rutas, conflictos, backend, estado compartido, recursos externos u otros riesgos del clasificador |
| Lote estándar | Sonnet        | El conjunto de PRs queda debajo de ambos umbrales y sin riesgos de integración                                                                         |
| Lote complejo | Opus          | El conjunto alcanza algún umbral o presenta riesgos de integración                                                                                     |

Los umbrales iniciales son 400 líneas sumando altas y bajas, u 8 archivos. Se aplican al PR individual y al lote por separado. Se mantienen los límites de elegibilidad. Opus siempre valida los bloqueos y realiza la integración de backend, recuperaciones y correcciones de CI. Un fallo de CI puede requerir una corrección antes de la revisión. En modo `routine` solo se edita la selección del lote.

**Simular lotes** vuelve a calcular la integración de hasta 20 intentos recientes del proyecto con los ajustes del formulario. Muestra cuántos habrían usado cada modelo, cuántos cambiarían y cuántos requieren Opus. No reevalúa parches, envía solicitudes ni cambia el historial. **Restaurar predeterminados** edita el formulario y requiere guardar para aplicar.

En modo `github`, cada revisor Claude necesita una rutina independiente de integración y validación. Usá el [protocolo de revisión](tools/cloud-review.md) con el rol fijo `haiku-review`, `sonnet-review` u `opus-review` y el modelo correspondiente. Los pares para Nihongo llevan los prefijos `NIHONGO_RENSHUU_HAIKU_REVIEW_ROUTINE_`, `NIHONGO_RENSHUU_SONNET_REVIEW_ROUTINE_` y `NIHONGO_RENSHUU_OPUS_REVIEW_ROUTINE_`, seguidos de `ID` y `TOKEN`. Para mantener compatibilidad, la rutina de validación recibe la propuesta en el campo histórico `haiku` y el modelo de origen en `primary_model`. Si falta un revisor seleccionado se interrumpe la revisión sin cambiar de proveedor.

**Codex Cloud** usa [la integración de GitHub](https://learn.chatgpt.com/docs/third-party/github). El comando de revisión no especifica un modelo. Para elegir [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) en el servidor, configurá `OPENAI_API_KEY` en el entorno de `stitch-worker`, elegí Astra en el nivel deseado y aceptá la facturación por API al guardar. Si la clave del servidor está ausente o vacía, se conserva la compatibilidad con la variable específica del repositorio, por ejemplo `NIHONGO_RENSHUU_ASTRA_API_KEY`. Esta vía envía a la Responses API los parches de las rutas afectadas, los cambios concurrentes, el nombre del proyecto, el número de PR y los SHA. Se usa `store: false` sin herramientas. La prueba local por suscripción usa la CLI en tu equipo y no necesita esa clave.

### Opción por proyecto con Codex CLI

Para ensayar en local sin iniciar el servicio, usá [review:local](tools/README.md). La opción del worker se configura por proyecto mediante el prefijo de sus rutinas. Si falta la variable o vale `routine`, sigue vigente la selección habitual. Por ejemplo, `NIHONGO_RENSHUU_REVIEW_MODE=codex` habilitaría la revisión individual para Nihongo en el worker. Un valor desconocido impide el envío.

1. El worker compara los SHA exactos del PR y de la base. Incluye los cambios de `develop` en los archivos afectados. Cada PR se revisa por separado, incluso en un lote mixto.
2. Codex CLI usa la sesión de ChatGPT. Por defecto, los cambios simples reconocidos en el parche se asignan a Haiku. Si cualquiera propone bloquear, Opus recibe el mismo diff y el motivo. Solo una confirmación produce un bloqueo de revisión primaria. Un descarte explícito deja continuar al PR. Una duda, un parche inválido o un error impiden iniciar la integración. El historial conserva los resultados por SHA.
3. Con todos los PRs aprobados, se vuelven a comprobar la base y las puntas. La rutina de Claude sigue preparando el commit y puede detener una integración insegura. Siguen vigentes la correlación de sesión, la validación del commit, el CI y los controles de merge. Las revisiones de backend sujetas a inspección obligatoria permanecen en su ruta de Opus.

El modo del worker requiere ambas CLI instaladas y autenticadas en la cuenta que ejecuta el servicio, además de las rutinas de integración. La imagen Docker actual no incluye esas CLI. Una reserva del cupo local sigue cubriendo un intento de lote. Cada revisión individual, validación e integración consume cuota de su proveedor. La prueba local se limita a las dos primeras etapas.

### Rutinas de integración

El worker clasifica localmente los lotes elegibles. Con los ajustes iniciales usa Sonnet 5.5 y selecciona Opus 5.5 si hay cambios de backend, si el lote suma al menos 400 líneas agregadas y eliminadas u 8 archivos, hay un conflicto informado por GitHub, un archivo eliminado o sin parche, cambios en el helper, background de la extensión o rutas de estado compartido definidas en src/review-model.ts. La reconstrucción tras fallo de CI usa Opus. El piloto individual se configura por separado.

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

### Mantenimiento de PRs abiertos

Cada cinco minutos, incluso mientras otro lote ocupa el turno, el worker actualiza la cola de ramas `stitch/` de cada proyecto con lotes habilitados. La sincronización conserva las sesiones y no consume una revisión. Si el validador vuelve a reconocer el workflow, se comprueban la sesión, la rama de resultado, la base y el commit antes de retomar un PR aprobado. Si avanzó `develop`, se exige una revisión sobre la nueva base. Una ejecución ya en cola en la PC conserva la reserva del intento original.

El worker retira un PR de integración reemplazado solo si coinciden el lote registrado, el autor, el número, la rama, el commit y las referencias a los PRs de origen. Cada origen debe haberse integrado en `develop` directamente o mediante un reemplazo registrado y confirmado en GitHub. No se tocan borradores, PRs sin registro, integraciones con comentarios o revisiones pendientes ni ramas modificadas. Una respuesta incierta al cierre queda reservada en `pr_retirements`. Comprobá el estado en GitHub antes de intervenir.

Para releases programadas, si el último candidato verificado o con un fallo de CI sigue abierto y `develop` permanece estable durante quince minutos, se puede actualizar el mismo PR y pedir CI nuevo. Se reserva tiempo para la próxima publicación y se respetan las pausas y el modo manual. Esta comprobación no publica en `main`.
