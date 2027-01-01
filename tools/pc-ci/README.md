# Reintentos privados de Stitch

El worker comprueba los jobs de GitHub Actions tras la revisión. Si un job obligatorio de un repo privado falla sin ejecutar pasos ni recibir un runner, guarda el intento y los identificadores en SQLite. La espera libera capacidad para otros proyectos. Cuando se usa el PR original, el proyecto espera hasta dos horas desde el pedido de CI para iniciar otro lote y el worker sigue comprobando el resultado aunque venza ese plazo. Un cambio en `develop` exige otra revisión y un CI nuevo.

El servicio de usuario consulta esa cola por SSH una vez por minuto. Usa la sesión local de `gh` para confirmar la anotación de facturación de cada fallo, el workflow, la rama, la base y la punta. Solo entonces agrega `stitch-ci-pc`. Un fallo real conserva la corrección habitual. Cada job de la nueva ejecución usa una VM descartable, de a una, con una etiqueta exclusiva para esa ejecución y registro JIT del repositorio. Sin una ruta directa verificada, cada lote empieza en GitHub.

En **Configuración → Proyectos → CI**, elegí **Solo GitHub** para excluir los PRs de ese proyecto de la cola de respaldo. **GitHub con respaldo en la PC** vuelve a habilitar la consulta. El ajuste no cancela trabajos en curso ni altera los checks necesarios, la instalación de workflows, la revisión con Codex, las releases o el post-merge.

## Dos workers

En [modo separado](../../docs/deferred-worker.md), agregá `STITCH_SPLIT_WORKERS=1` a `~/.local/share/stitch-ci/host.env` y actualizá `agent.py`, `production.py` y `src/review/tools/fallback.ts` en sus directorios instalados. Reiniciá `stitch-ci.service` y `stitch-codex.service` entre trabajos. La cola de proyectos usa el volumen `stitch-orchestrator-state`. El agente de CI solo acepta del volumen `stitch-maintainer-state` la habilitación y las ofertas del orquestador.

Cada volumen debe tener una sola réplica. En modo separado, el agente consulta `bun src/pc-queue.ts snapshot` una vez por volumen al inicio del ciclo. Si alguna réplica todavía usa el protocolo anterior, consulta `managed` y `offers` por separado en ambos volúmenes. Después de procesar un pedido de CI, el agente da prioridad al otro volumen. Si sus pedidos todavía no están listos, sigue con la primera cola en el mismo ciclo. Las revisiones de Codex también alternan colas y conservan su destino al responder.

Si una lectura falla, el agente de CI registra **Projects queue unavailable** o **Maintainer queue unavailable** y sigue con la otra cola. Una reserva del worker de proyectos también deja disponibles las ofertas del orquestador. Durante la reserva se suspenden las verificaciones de producción, las recuperaciones de releases y las confirmaciones de Loop. Al reanudar se vuelve a consultar el estado vigente, sin reiniciar el plazo de reintento de producción.

Para volver al modo combinado, quitá la variable y reiniciá ambos agentes una vez verificado el registro restaurado. Seguí la [guía de recuperación](../../docs/deferred-worker.md#recuperación).

## Ruta directa por proyecto

El worker verifica que cada proyecto privado tenga el workflow activo y la [plantilla exacta](../../src/review/pc/stitch-ci.yml) en `develop`. La cola informa por separado los proyectos habilitados para la ruta directa, los que eligieron **Siempre PC** y los que tuvieron una ruta antes. El timer solo puede retirar la variable de una ruta inactiva. Si el proyecto se quita, se pausa o pierde la plantilla, deja de recibir pedidos directos. Si falla la consulta de un proyecto, el timer sigue con los demás.

Si los resultados de combinación de GitHub quedaron desactualizados, el worker puede pedir a GitHub que incorpore `develop` en las ramas seleccionadas, sin forzar y con el commit esperado. Solo lo hace después de validar las bases y los requisitos de la actualización individual. Cada commit nuevo vuelve a revisión. La PC debe verificar el lote nuevo antes de integrar.

Si Stitch vuelve a poner en curso la tarea al recibir una confirmación de CI, el worker conserva su turno individual hasta 15 minutos desde el envío confirmado. La reserva caduca si cambia el commit y no extiende la vigencia del resultado de la PC. La tarea debe completarse y superar las verificaciones actuales antes de integrar.

Cuando el worker identifica una regla de ESLint que un recordatorio anterior omitió, vuelve a pedir una revisión con esa evidencia. La regla solo permite revisar el cambio. El agente sigue verificando el PR, el commit, la base y la ejecución completa del job.

Con la ruta directa, Actions puede mostrar la ejecución como `pending` aunque el job `Stitch verify` esté en `queued`. Para la primera ejecución directa, el worker y la PC comprueban que sea el único job, que no tenga runner asignado y que coincidan la etiqueta, el PR, la base y el commit. Esto permite gestionar la espera. La integración sigue requiriendo pruebas exitosas.

Si en el CI administrado falla únicamente el paso `Install media test dependencies`, el worker distingue la instalación fallida de un fallo en las pruebas del proyecto. Ambos bloquean la integración. El worker separa los lotes afectados y puede pedir a la tarea original que vuelva a verificar el cambio. La PC sigue exigiendo un resultado exitoso de `Run project checks`.

En **Configuración → Proyectos → CI de pull requests**, elegí **Siempre PC** para que los nuevos checks de ramas internas `stitch/` usen la PC sin esperar un rechazo de facturación. El timer escribe `pc:manual` en `STITCH_PC_BILLING` después de verificar el repositorio privado y la plantilla de `develop`. La preferencia se guarda por proyecto. El marcador no vence y tampoco concede una aprobación. Si la PC no está disponible, los jobs esperan. Los cambios requieren sincronización con GitHub y no redirigen jobs existentes.

**Solo GitHub** quita la ruta directa y el respaldo de PRs. Una pausa retira la ruta hasta que se reanude el proyecto. Al volver a **Automático**, el timer quita el marcador manual y retoma la detección habitual. Antes de volver a una versión anterior, seleccioná Automático y verificá que `pc:manual` haya desaparecido. Actualizá el agente y el timer junto con el worker y el panel para que interpreten la misma lista de proyectos.

En Automático, el timer de usuario `stitch-billing.timer` consulta al worker y a GitHub cada minuto. Ante un rechazo de facturación verificado en el último PR de Stitch del proyecto privado, registra el run y su vencimiento en la variable de Actions `STITCH_PC_BILLING`. La hora se calcula desde el inicio del intento alojado. El timer borra la variable al vencer el plazo de una hora, al pausar el proyecto o al elegir **Solo GitHub**. Requiere la PC conectada, acceso SSH al worker y permisos locales de escritura de variables del repositorio. Un reinicio conserva la hora original.

Si Stitch actualiza con `develop` el PR que tiene el turno individual, reserva ese turno hasta 15 minutos desde el pedido confirmado para revisar el nuevo commit. Si vence el plazo o cambia otra vez el commit, sigue con la cola. La aprobación y el CI del commit anterior no se trasladan. Los lotes independientes que deban separarse se agregan al final de la cola individual.

La cola toma las aprobaciones y los pedidos de corrección de Codex ya confirmados en la PC. No busca ramas de Claude para esos resultados. El worker selecciona primero los PRs aprobados de cada proyecto. Una selección verificada conserva el CI propio del repositorio. Con la plantilla gestionada pide un único job para la rama temporal `stitch/integration-…` de cada conjunto. Conserva la selección en `project_batch_state` por repositorio y workspace y los comprobantes de publicación en `loop_effects`. La PC exige la solicitud del worker para el PR de integración. Una etiqueta en cola en un PR original no autoriza otra VM. Una espera individual por facturación puede quedar pendiente mientras se verifica un lote independiente. Mientras se valida el lote, solo se comprueban sus integrantes. Los demás PRs y correcciones esperan. El agente sigue ejecutando una VM por vez.

El panel refleja estos estados en **Estado del servicio → Respaldo en PC y lotes** (ventana activa de `STITCH_PC_BILLING` consultada en solo lectura con caché ETag en los ciclos programados, cola pendiente en `loop_pc` con aviso en naranja a partir de 5 minutos sin telemetría directa de temperatura ni memoria desde la PC, estado del lote de `bookmark-save` y respaldo individual) y muestra el aviso de ruta directa vigente en **Configuración → Proyectos → CI de pull requests**, sin requerir cambios en los scripts de `tools/pc-ci/` ni en las unidades de `systemd`.

La plantilla de `develop` elige `stitch-direct-ID` para los nuevos checks de ramas internas `stitch/` del propietario o Stitch. El agente espera la aprobación y la solicitud del worker para iniciar la VM. Comprueba ambos commits, la plantilla, el actor, el único job y su etiqueta. La ruta directa conserva el mismo run y exige el paso **Run project checks**. El rechazo inicial que activó el modo sigue su respaldo habitual con `stitch-ci-pc`. Al vencer el plazo se prueba GitHub con el próximo trabajo real. Las releases, el post-merge y Dependabot conservan su ruta.

Instalá el worker y el agente actualizados entre trabajos. Actualizá el workflow de cada proyecto que vaya a usar esta ruta con la plantilla exacta de este directorio mediante un PR verificado. Desde la raíz del orquestador ejecutá lo siguiente.

```sh
install -m 700 tools/pc-ci/agent.py ~/.local/share/stitch-ci/
install -m 600 tools/pc-ci/{billing.py,profiles.py,enroll.py,native.py,postmerge.py,production.py} src/project-profiles.json src/review/pc/{branches.json,stitch-ci.yml} ~/.local/share/stitch-ci/
install -m 644 tools/pc-ci/stitch-billing.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user restart stitch-ci.service
systemctl --user enable --now stitch-billing.timer
journalctl --user -u stitch-billing.service -n 10
```

Para desactivar el cambio elegí **Solo GitHub** y comprobá que desaparezca la variable antes de detener el timer. Si la PC está desconectada, los trabajos directos pueden quedar en cola hasta que se reconecte. Conservá el agente actualizado para los pedidos en curso.

## Cuenta del agente

El agente usa `GITHUB_OWNER` de `~/.local/share/stitch-ci/host.env` con valor predeterminado `franprince`. Debe coincidir con la cuenta personal configurada en el worker y en la sesión de GitHub de la PC. Una cuenta inválida impide el arranque. Los proyectos de otro propietario se descartan. No compartas el directorio de reservas entre cuentas. Para actualizar, instalá juntos `agent.py`, `thermal_retry.py`, `enroll.py`, `native.py` y `postmerge.py` entre jobs y reiniciá `stitch-ci.service`. La verificación especial de producción de Asaichi sigue limitada a la cuenta original.

## Proyectos importados

En cada ciclo la PC lee la instantánea `bun src/pc-queue.ts snapshot` en la réplica activa (que reúne `projects`, `fallback`, `production`, `loopChecks` y `requests` en una sola consulta SSH). `projects` se arma con los proyectos verificados del registro de Loops, y excluye al orquestador, los proyectos con integración propia y las pausas. Si el ciclo ejecuta una verificación de producción o cualquier revisión de `loopChecks` (incluso sin acción o con error), el agente vuelve a leer la instantánea antes de recorrer `requests`. Si la instantánea falla o un worker anterior devuelve una lista para `bun src/pc-queue.ts snapshot`, el agente respalda el ciclo consultando `bun src/pc-queue.ts managed` para mantener producción y Loops activos y luego `bun src/pc-queue.ts offers` por separado para recuperar todos los pedidos, incluidas las ofertas conjuntas (y también recurre a `bun src/pc-queue.ts offers` si falla la relectura); ante respuestas inválidas falla cerrado sin despachar. Antes de actuar sobre un pedido o una confirmación, el agente sigue revalidando contra `bun src/pc-queue.ts offers` o `bun src/pc-queue.ts managed`. El servicio atiende primero la cola normal y revisa cada proyecto nuevo o sin configurar aproximadamente cada 15 minutos mientras está libre.

Para repositorios del propietario configurado con `develop`, sin CI de PR y con archivos de proyecto reconocidos, `enroll.py` propone únicamente `.github/workflows/stitch-ci.yml` desde `codex/managed-dependency-ci`. No toma ramas existentes, forks ni repositorios archivados. Conserva los workflows de publicación y programación. Si no puede determinar los eventos de un workflow, deja el repositorio intacto. La sesión local de `gh` necesita permiso para escribir workflows y gestionar PRs. Instalá PyYAML para distinguir los workflows ajenos al PR.

La PC guarda una reserva en `enrollment/PROYECTO.json` antes de crear la rama y otra en `enrollment/PROYECTO.merge` antes de integrar. Si se pierde la respuesta, inspeccioná GitHub y las reservas antes de intervenir. Para integrar exige que sigan vigentes la autorización, el único cambio, la base, la punta y el resultado de `Run project checks`. Una revisión pendiente, una modificación del PR o una base nueva detienen esa propuesta.

El respaldo privado funciona con las plantillas verificadas de CI administrado. Admite la instalación, PRs de Dependabot y ramas `stitch/` de Loops aprobadas. El worker y la PC comprueban la plantilla en la base y la punta para los PRs posteriores. Cambiar la plantilla requiere actualizar las versiones admitidas en `src/managed-ci.ts` y `agent.py` y comprobar las instalaciones existentes.

La plantilla comprueba si existen Go, Cargo, Rust, Make y el compilador de C cuando el repositorio los necesita. Instala las herramientas que falten dentro del runner descartable. Si un proyecto requiere otra versión o bibliotecas adicionales, la instalación queda pendiente hasta que pase su CI.

Para retomar un lote fallido tras un respaldo en la PC, el worker vuelve a comprobar la rama de integración, el workflow, los jobs requeridos y el run posterior al rechazo. La etiqueta del runner debe ser `stitch-pc-<id del run>`. Esta lectura no inicia otro respaldo. Si hay un bloqueo manual o una revisión pendiente en los PRs originales o en la integración, el worker espera.

### Confirmar un job de GitHub

Actualizá el agente junto con el worker. Si GitHub deniega al worker el resumen de checks por GraphQL y al menos una lectura de checks o estados por REST en un PR privado con CI administrado, la PC puede verificar el job exitoso de GitHub desde la cola `loopChecks`. La cuenta de `gh` necesita lectura de Actions, checks, estados, contenido y PRs. Esta operación solo consulta GitHub y confirma la solicitud al worker. No usa una VM ni cambia etiquetas.

El agente verifica la plantilla, el PR, la rama, ambos commits y el primer intento del run y job en `ubuntu-24.04`. Exige que haya corrido `Run project checks` y que todos los checks y estados estén completos y en verde. Verifica también que el estado combinado corresponda al commit y concuerde con los estados individuales. GitHub informa `pending` cuando no hay estados. La confirmación dura tres minutos y solo vale para esa solicitud. Mientras espera la lectura, un PR individual puede ceder el turno. Un lote en integración conserva su reserva. Un job omitido, un cambio de base o una lectura incompleta impiden integrar. El worker vuelve a validar la selección antes del merge.

### PRs de Loop anteriores a la instalación

Para actualizar una rama anterior al alta, el worker exige una aprobación contra la punta vigente, un ancestro verificado y la incorporación de la plantilla conocida en `develop`. Comprueba que el archivo esté ausente en el commit revisado, que la plantilla sea el único workflow y esté activo, y que no haya ejecuciones de PR para ese commit o haya una sola rechazada sin empezar en la base anterior. La actualización queda reservada por PR, base y commit. No inicia una VM ni transfiere la aprobación al commit nuevo.

Si Stitch informa que una tarea falló por facturación de GitHub Actions, la PC sigue exigiendo la anotación de GitHub para despachar. Para solicitar la finalización de la tarea, el worker exige la confirmación de la PC sobre el reemplazo y los demás checks. Un pedido de corrección ya enviado o sin confirmar no se repite. La tarea debe pasar a completada y el worker vuelve a comprobar la revisión y el CI antes de integrar.

## Workflows propios

La instantánea de solo lectura `bun src/pc-queue.ts snapshot` (y el modo de respaldo `bun src/pc-queue.ts managed`) devuelve también `fallback`, el conjunto activo de proyectos habilitados, importados y el propio orquestador. Solo una negativa de facturación comprobada en un repositorio privado admite la PC. Los repositorios públicos siguen en GitHub. Se mantienen el flujo de cuatro jobs de Asaichi, su release a main y las plantillas ya instaladas.

Cuando una importación privada usa workflows propios en `develop`, `native.py` inspecciona los archivos de la base sin ejecutar código local. Si son compatibles, propone en `codex/custom-pc-ci` un único commit con las rutas de runner y, cuando falte, el evento `labeled` limitado a las etiquetas de Stitch. Comprueba que el resto de la definición siga igual. La reserva local `native/PROYECTO.json` evita repetir una escritura ambigua. El servicio solo integra su propuesta original con base y punta vigentes, todos los jobs aprobados y sin revisiones ni comentarios pendientes. Una propuesta modificada o con base desactualizada queda sin integrar.

Se admiten hasta 12 workflows con jobs de PR en `ubuntu-latest` o `ubuntu-24.04`, nombres distintos y hasta 64 jobs por workflow, incluidas matrices estáticas simples. Se conservan los jobs exclusivos de push. Las rutas dinámicas o privilegiadas, los secretos explícitos, permisos de escritura en jobs de PR, entornos, filtros por archivos, anclas, llamadas reutilizables y `pull_request_target` quedan fuera de la adaptación automática. Los proyectos que requieran paquetes especiales deben instalarlos en sus pasos de CI. Si cambia el selector aprobado en `native.py`, actualizá las firmas de `src/native-ci.ts` y comprobá las versiones ya instaladas.

Se verifica cada intento rechazado y cada anotación antes de aplicar una sola etiqueta por grupo. Un intento con error real no habilita la PC. El worker conserva el conjunto de jobs durante la espera y comprueba cada resultado en la nueva ejecución. Solo se omiten jobs de publicación que la base limita explícitamente a push. Si un prerrequisito no arrancó por facturación, sus dependientes también deben ejecutarse en el reintento. La baja o pausa de un proyecto lo quita de la cola. El servicio usa la sesión local de GitHub para las propuestas de configuración y nunca entrega esa sesión al invitado.

## Checks después del merge

El agente toma la lista activa `fallback` de `bun src/pc-queue.ts snapshot` (o de `bun src/pc-queue.ts managed` en el respaldo y al revalidar membresía). Revisa una punta por ciclo, por turnos, aproximadamente cada 15 minutos por rama cuando la PC está libre. Admite `develop` y `main` de proyectos privados del propietario, incluidas las nuevas importaciones. Asaichi mantiene su verificador de releases. Solo entra el merge vigente de un PR del mismo repositorio integrado por el propietario, con dos padres que coincidan con base y punta. Los pushes directos, squash, forks y proyectos pausados quedan fuera.

Si existen checks de push compatibles, la PC busca sus intentos originales en el commit integrado. Cuando el proyecto solo tiene la plantilla de PR de Stitch o verificaciones propias ya adaptadas, primero pide a GitHub una ejecución en una rama de verificación. El agente exige el inventario completo de jobs y comprueba cada rechazo por facturación antes de reservar un único respaldo. Una prueba fallida, una omisión, un runner ya asignado al job fallido o una anotación dudosa impiden el respaldo.

Las ramas `stitch-pc/post-RAMA-SHA` y su variante con sufijo de intento contienen solo cambios de CI sobre el merge. Los jobs hacen checkout del SHA original con permisos de lectura. Se admiten los comandos de la plantilla conocida y workflows de Ubuntu con checkout fijado, pasos de prueba, acciones de configuración compatibles y matrices estáticas. Se excluyen los flujos que requieren secretos, escritura, publicación, entornos, eventos encadenados o condiciones ambiguas. El agente respeta las ramas de despliegue y no envía webhooks.

El resultado aparece en GitHub en el commit integrado como **Stitch post-merge / RAMA** con enlace a Actions. Solo se informa éxito después de comprobar de nuevo la punta, la membresía, los intentos, los runners y los pasos. Si GitHub ya verificó directamente el push no se agrega otro estado. Los rechazos originales se conservan. Para diagnosticar, revisá `journalctl --user -u stitch-ci.service`, Actions y las reservas en `~/.local/share/stitch-ci/postmerge/PROYECTO/RAMA-SHA/`. Una respuesta ambigua bloquea escrituras duplicadas. Verificá las referencias antes de intervenir.

Para actualizar, instalá `postmerge.py` y `thermal_retry.py` junto a `agent.py` con el servicio entre jobs y reinicialo. La sesión local de GitHub necesita publicar workflows en ramas de verificación y estados de commit, además de administrar runners. El worker conserva sus permisos. Volver a la versión anterior del agente entre jobs desactiva este respaldo y conserva las reservas.

## Releases de Asaichi Coffee

Para `asaichi-coffee` habilitado en `RELEASE_REPOS`, el worker puede ofrecer a la PC el último candidato verificado de `release/*` a `main`. La PC comprueba la rama, el PR abierto, los tres commits y el workflow de la punta contra el de `develop`. Antes de agregar la etiqueta comprueba la anotación de facturación de cada job fallido. Una respuesta perdida conserva la reserva por ejecución e intento.

La nueva ejecución debe incluir Verify, Security audit, Integration tests y Container image con la etiqueta exclusiva `stitch-pc-ID`. Todos deben ejecutarse con éxito para la misma base y punta. Una pausa, un cambio de commit o un intento ambiguo impiden usar ese resultado. El backup y el despliegue quedan fuera del respaldo.

Si un job obligatorio se ejecutó y falló, Stitch marca la release como **Falló** y libera el proyecto para lotes de `develop`, aunque queden jobs en cola. La PC puede investigar la última release nocturna programada dentro de su plazo original. Requiere la reserva local del primer respaldo, las anotaciones de facturación, la rama y los commits registrados, el workflow verificado y los cuatro jobs del mismo intento. Al menos un job fallido debe tener la anotación de GitHub que confirma la desconexión del runner. Otro job del mismo intento puede haber agotado su plazo si GitHub lo canceló y registró exactamente el límite de ese job (10 minutos para Verify, 5 para Security audit y 15 para Integration tests y Container image). Se requiere un paso exitoso y ningún paso fallido. Una cancelación manual o un vencimiento aislado no habilitan la recuperación. Un paso fallido, una pausa o un resultado ambiguo impiden la recuperación.

La PC completa los jobs en cola del primer intento. Cuando termina la ejecución, confirma la desconexión por SSH. El worker revisa de nuevo el candidato y las revisiones antes de aceptar la solicitud. La PC guarda `dispatched/recovery-ID` antes de pedir una sola repetición completa de la misma ejecución. Si se pierde la respuesta, la reserva evita otra solicitud. El worker exige el intento 2 con los cuatro jobs ejecutados con éxito. Si avanzó `develop`, vuelve a validar la actualización y exige CI nuevo. No se cancelan jobs ni se combinan resultados. El reintento necesita permisos de escritura de Actions en la sesión local. Actualizá el worker y, entre jobs, instalá juntos `agent.py`, `thermal_retry.py` y `thermal.py` antes de reiniciar el servicio.

Primero integrá el workflow de Asaichi en `develop`. Actualizá `agent.py` con el servicio local inactivo entre jobs, reiniciá el servicio y desplegá el worker. Para verificar sin publicar, usá `bun --no-env-file src/service.ts refresh-release asaichi-coffee 353` dentro del worker. Compará la ejecución inicial, sus anotaciones y los cuatro resultados de la nueva ejecución con los commits del PR. La verificación solo puede actualizar el PR de release existente.

### Verificación de producción

El campo `production` de `bun src/pc-queue.ts snapshot` (y de `bun src/pc-queue.ts managed` en el respaldo y al revalidar antes de actuar) ofrece únicamente el último fallo de un workflow de producción de Asaichi, con el proyecto habilitado y sin pausa. La PC compara el PR cerrado y sus dos commits con el merge vigente de `main`. Revisa los intentos más recientes de los dos workflows de push. Cada fallo debe tener cero pasos, ningún runner y una única anotación de facturación. Si hay un error real, un job omitido o un workflow distinto, inspeccioná Actions. La PC vuelve a consultar los casos bloqueados cada 15 minutos.

La sesión local de GitHub requiere permisos para crear una rama con un workflow. La PC genera `checks.yml` a partir de las dos definiciones aprobadas en el merge. Crea una sola rama `stitch-pc/production-RUN-INTENTO-RUN-INTENTO` con ese cambio, sin PR ni despliegue. Los cinco checkouts apuntan al merge publicado y la comparación de migraciones usa el padre de main. Cada job usa la etiqueta exclusiva de la ejecución. La prueba de producción espera a los cuatro jobs. El flujo no admite `BACKUP_GATED_DEPLOY=true`.

El archivo local `production/production-RUN-INTENTO-RUN-INTENTO` reserva la escritura y conserva el commit de verificación. Si se pierde la respuesta, compará esa reserva con la rama y la ejecución antes de intervenir. La PC reanuda la ejecución existente. Solo al terminar invoca por SSH `bun src/production-pc.ts MERGE COMMIT_VERIFICACION RUN`. El worker valida con su propio cliente las ejecuciones, el archivo generado, los pasos y la punta de main. Actualiza la misma solicitud si sigue vigente y sin pausa. En Releases aparece el enlace a la verificación exitosa. Los intentos rechazados conservan su resultado en GitHub.

Durante una pausa, la solicitud deja de aparecer en la cola de la PC. Al volver a verla, el agente retoma la ejecución guardada sin repetir los jobs aprobados. Después de crear la rama o ejecutar una máquina, vuelve a consultar los controles una vez antes de atender otras colas. Si faltan recursos o falla la conexión, vuelve a intentar a partir de los 60 segundos. Si la evidencia es inválida, espera 15 minutos. Un cambio de solicitud o una pausa observada descarta esa espera. Una máquina ocupada puede demorar la siguiente consulta.

**Repetición completa autorizada.** Si en el primer intento de la PC solo falló `Run bun run verify`, los otros tres jobs de la tienda pasaron y el smoke quedó sin ejecutar, el operador puede autorizar una sola repetición. Tras confirmar el merge de producción, la ejecución de la PC y el motivo del fallo, guardá el ID decimal de esa ejecución en `$DATA_DIR/production-recheck-<SHA completo del merge>.txt` en el volumen del worker. Usá un archivo regular del usuario del worker con permisos `0600`. La aprobación corresponde solo a ese merge y a esa ejecución. Quitar el archivo revoca la aprobación. Una pausa sigue impidiendo nuevos despachos y la confirmación.

La PC reclama `production/recheck-<ID>` antes del envío automático. Si se pierde la respuesta, conserva esa reserva y espera evidencia en GitHub. No borres la reserva ni repitas el envío. El worker comprueba el primer fallo y exige que los cinco jobs y todos sus pasos obligatorios pasen en el segundo intento. Si Verify vuelve a fallar, la PC permite que terminen los jobs independientes de la tienda ya en cola. El smoke depende de los cuatro resultados exitosos. Un segundo fallo deja la release bloqueada, sin otro reintento. Esta acción no modifica ningún PR ni vuelve a desplegar la tienda.

Para actualizar, desplegá el worker y, entre jobs, instalá `production.py` junto a `agent.py` y reiniciá `stitch-ci.service`. Para desactivar esta ruta restaurá el agente anterior entre jobs. Si cambian los workflows, revisá los pasos y permisos antes de actualizar `SOURCES` en `production.py` y la huella de `approvedWorkflow` en `src/production-pc.ts`. Compará el archivo generado con ambos originales y comprobá los cinco checkouts, la base y las condiciones del runner.

## Instalar en Linux x86-64

La imagen base incluye FFmpeg y ffprobe. La prueba de arranque ejecuta ambos como `runner`. Así las pruebas multimedia evitan descargar e instalar los paquetes en cada VM. Las imágenes anteriores siguen usando la instalación de respaldo del workflow. Para aplicar el ahorro, prepará y probá una imagen nueva en otro directorio y reemplazá la base entre trabajos con el servicio detenido.

Se necesitan KVM, QEMU con red de usuario, qemu-img, dosfstools, mtools, Python 3 con `venv` y las dependencias de `tools/pc-ci/requirements.txt` (`PyYAML`), gh, SSH y systemd de usuario. La sesión del propietario necesita administrar runners de cada repo privado, leer checks y gestionar etiquetas. La cuenta SSH ya debe poder ejecutar Docker mediante sudo sin interacción. Verificá la clave del host antes de activar el servicio. No copies credenciales a la VM. La cuenta del host tiene acceso privilegiado y solo debe ejecutar archivos revisados. El invitado tiene Docker y sudo, así que sus reglas de red sirven de precaución adicional y no garantizan aislamiento de la LAN ante código hostil.

Desde la raíz del orquestador, prepará un directorio privado. El checksum de Ubuntu corresponde a la imagen Noble del 15 de diciembre de 2026. Si la imagen o la versión del runner cambian, verificá los nuevos hashes antes de actualizar `checksums` y el tamaño del archivo de runner en `user-data`.

```bash
umask 077
scripts="$PWD/tools/pc-ci"
mkdir -p ~/.local/share/stitch-ci ~/.config/systemd/user
cd ~/.local/share/stitch-ci
curl -fLO https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img
curl -fLo runner.tar.gz https://github.com/actions/runner/releases/download/v2.339.1/actions-runner-linux-x64-2.339.1.tar.gz
"$scripts/prepare.sh"
"$scripts/smoke.sh"
install -m 600 "$scripts/timings.py" "$scripts/thermal_retry.py" "$scripts/postmerge.py" "$scripts/production.py" "$scripts/native.py" "$scripts/enroll.py" "$scripts/profiles.py" .
install -m 600 "$scripts/../../src/project-profiles.json" "$scripts/../../src/review/pc/"{branches.json,stitch-ci.yml} .
install -m 700 "$scripts/agent.py" "$scripts/vm.sh" .
install -m 644 "$scripts/stitch-ci.service" ~/.config/systemd/user/
printf 'STITCH_SSH=%s\n' 'usuario@servidor' >host.env
systemctl --user daemon-reload
systemctl --user enable --now stitch-ci.service
```

En modo combinado, el agente ejecuta `bun src/pc-queue.ts` en la réplica que monta `stitch-orchestrator-state`. Con [dos workers](#dos-workers), consulta cada réplica por separado. El comando remoto `bun src/pc-queue.ts` (en sus modos `snapshot`, `managed`, `offers` y por defecto) lee la cola del volumen de esa réplica. Para las integraciones conjuntas, el agente consulta `snapshot` (u `offers` en el respaldo y al revalidar) y reserva un turno con `claim-group` antes de lanzar la VM. El worker vuelve a comprobar el proyecto, la base, la rama, el commit, los jobs y el cupo en la misma transacción. Si se retira el proyecto mientras la VM sigue en ejecución, la reserva se conserva hasta su devolución o vencimiento. El agente devuelve el turno con `release-group` al terminar. El worker vuelve a evaluar los proyectos en espera al recibir la devolución válida. Si se pierde la conexión, la reserva vence a los 70 minutos. El CI en ejecución mantiene su propio turno. Para actualizar, desplegá el worker y después instalá el nuevo `agent.py` y reiniciá `stitch-ci.service` entre jobs. Un agente antiguo no recibe ofertas conjuntas. Sin el monitor, la VM usa 4 vCPU, 6 GiB y una copia temporal sobre un disco virtual de 30 GiB. Al terminar se descarta el disco de cambios. No comparte el socket de Docker ni carpetas del host.

## Confirmación de Loops

Instalá juntos el catálogo de proyectos, las ramas, la plantilla y los módulos de Python de la misma versión. El agente lee los archivos instalados en su directorio, nunca los del PR. Los workflows del orquestador permiten el respaldo para ramas `stitch/` y PRs autenticados de Dependabot. Los demás nombres usan el runner hospedado. El agente también reconoce la expresión anterior para proyectos con ramas de integración y alta automática.

Actualizá `agent.py` junto con el worker. Entre jobs, ejecutá desde la raíz del repositorio `install -m 600 tools/pc-ci/thermal_retry.py ~/.local/share/stitch-ci/`, `install -m 700 tools/pc-ci/agent.py ~/.local/share/stitch-ci/agent.py` y `systemctl --user restart stitch-ci.service`. El agente anterior no procesa `loopChecks` en `bun src/pc-queue.ts snapshot` ni en `bun src/pc-queue.ts managed`.

Si el resumen de GitHub no confirma un respaldo de **Stitch verify**, la PC lee todos los checks y estados del commit, las anotaciones de facturación y los pasos reales. Confirma por SSH con `bun src/loop-checks.ts ID` solo el pedido vigente, ligado al PR, rama, base, punta, ejecución y job. La lectura de un job ya terminado puede esperar hasta 30 minutos si la VM está ocupada. El comprobante dura tres minutos y tiene prioridad en el próximo ciclo. Los pedidos de ejecución y de etiquetas siguen venciendo a los tres minutos. El worker vuelve a verificar la aprobación, los jobs y el estado de merge. Un check adicional fallido o pendiente impide la confirmación. Buscá **Loop CI** en el registro del servicio.

Si el propio PR conserva la base de un respaldo anterior, el worker puede pedir a GitHub actualizar la rama de Stitch después de verificar la aprobación contra la base vigente. Una respuesta incierta queda reservada en `loop_effects` como `loop-update-branch`. Si la última ejecución administrada terminó sobre otra base, la PC puede pedir una ejecución normal con `stitch-ci` una vez por pedido. Para ese reintento, GitHub puede mostrar en el PR la base vigente o la de esa ejecución. La PC vuelve a comprobar el pedido, el PR, la punta de `develop`, el workflow y la ejecución antes de aplicar la etiqueta. La ejecución anterior nunca confirma el CI de la base nueva. Ante una respuesta incierta revisá la reserva `dispatched/refresh-ID` y Actions antes de intervenir. El respaldo sigue requiriendo un rechazo de facturación para la nueva base. Si una corrección llegó con la base anterior y todavía no se registró su respaldo, el worker comprueba que GitHub no inició el job de ese PR y ese par de commits. Solo usa esa evidencia para actualizar la rama.

## Pausa por temperatura

En Linux con sensores Intel `coretemp`, podés activar el monitor para todos los proyectos del agente. Instalalo desde la raíz del repo entre jobs. Conservá los límites locales de CPU y memoria. Este archivo reemplaza el control anterior de arranque con el mismo nombre.

```bash
install -m 600 tools/pc-ci/thermal.py tools/pc-ci/thermal_retry.py ~/.local/share/stitch-ci/
install -m 700 tools/pc-ci/agent.py tools/pc-ci/vm.sh ~/.local/share/stitch-ci/
mkdir -p ~/.config/systemd/user/stitch-ci.service.d
install -m 644 tools/pc-ci/60-startup-headroom.conf ~/.config/systemd/user/stitch-ci.service.d/
systemctl --user daemon-reload
systemctl --user restart stitch-ci.service
journalctl --user -u stitch-ci.service -f
```

El monitor consulta cada dos segundos la temperatura máxima de los paquetes de CPU. Desde 76 °C hasta menos de 80 °C limita el trabajo del agente y su VM a 100 ms cada 500 ms para mantener la conexión. A partir de 80 °C o si falla la lectura, suspende el grupo por completo. Con una lectura inferior a 80 °C y al menos 1 GiB disponible puede reanudar el trabajo limitado. Una temperatura alta sostenida puede interrumpir la conexión.

Para recuperar la velocidad normal de una VM en curso o del agente, con una cuota de hasta un núcleo exige tres lecturas seguidas por debajo de 76 °C en cuatro segundos. Con una cuota mayor o sin cuota, exige un minuto seguido por debajo de 70 °C. Además, iniciar una VM nueva requiere un minuto completo por debajo de 76 °C. El agente comprueba ese margen al registrar el runner y antes de arrancar QEMU. Un intervalo de cuatro segundos sin lecturas reinicia la espera. Los registros indican `waiting to start`, `started`, `throttled`, `paused` y `resumed`.

Antes de registrar cada runner y otra vez al lanzar QEMU, el agente mide los recursos. Asigna entre 2 y 6 GiB en pasos de 512 MiB, hasta la mitad de la memoria disponible. Deja 512 MiB adicionales dentro de los límites de memoria del servicio para el agente y QEMU. Con 6 GiB disponibles y margen suficiente en el servicio, asigna 3 GiB. Ajusta de 1 a 4 vCPU según la afinidad, la carga de un minuto, la memoria y la cuota del servicio. Desde 70 °C usa una sola vCPU. Si hay menos de 4 GiB disponibles, falta margen en el servicio o la carga alcanza el número de CPU permitidas, aplaza la VM y vuelve a evaluar la solicitud en otro ciclo. Buscá `waiting for capacity` y `Stitch CI VM` en el registro. La VM conserva su tamaño durante el job.

La suspensión conserva los procesos. Los plazos de GitHub, las conexiones y los temporizadores de los jobs siguen corriendo. Si vence un plazo, revisá el resultado real en Actions y la reserva antes de reintentar. El monitor no cambia los estados de GitHub. Para volver al servicio sin monitor, entre jobs mové el archivo `60-startup-headroom.conf` fuera del directorio de configuración, recargá systemd y reiniciá el servicio.

### Reintento por timeout térmico

Los PRs y lotes de Loop con el workflow administrado pueden repetir una vez la misma ejecución. El worker conserva el candidato hasta diez minutos tras el primer fallo de **Run project checks** en la PC. Si las anotaciones descartan un timeout exclusivo de Vitest o la pausa registrada no alcanza, el agente lo informa por SSH. El worker verifica la solicitud vigente y procesa el fallo en el próximo ciclo. El aviso solo corresponde al mismo proyecto, PR, rama, commits, ejecución e intento. Nunca aprueba un check. Si falta evidencia o el agente todavía no se actualizó, se mantiene el límite de diez minutos. Aplica tanto al envío directo como al respaldo por facturación. Requiere permiso de escritura de Actions. El agente vuelve a comprobar la cola, el PR privado, la base, la punta y el workflow antes de solicitar el intento 2.

El supervisor registra los intervalos de suspensión completa por temperatura de cada VM en el host. El agente contrasta `thermal/NOMBRE_DEL_RUNNER` con el runner de GitHub. Exige una suspensión dentro del paso fallido que cubra al menos el timeout más largo indicado por Vitest. Solo admite vencimientos de tests o hooks. La reducción de velocidad, la pérdida de telemetría, otros errores o una ejecución sin registro local impiden repetirla.

Antes de solicitar el reintento, exige un minuto seguido por debajo de 76 °C y capacidad para arrancar la VM. Reserva `dispatched/thermal-ID` antes del pedido a GitHub. Si la respuesta se pierde, consultá el historial del run. La reserva evita duplicados tras reinicios. El segundo intento debe ejecutar los checks y pasar todas las verificaciones. Si vuelve a fallar o vence la ventana de inspección, se aplica el manejo habitual del fallo. No se reabren lotes cerrados.

## Operación

- Verificá el servicio con `systemctl --user status stitch-ci.service` y `journalctl --user -u stitch-ci.service -n 30`. Revisá en Actions el run y cada job. El worker vuelve a comprobar los resultados antes del merge.
- Si hay una interrupción al poner la etiqueta, consultá el historial del PR y el archivo `dispatched/ID-INTENTO`. Se reserva antes del POST. No vuelvas a pedir el intento si GitHub ya registró la solicitud. Un job en cola en GitHub puede expirar si la PC se desconecta tras solicitarlo.
- Para desactivar el servicio, esperá a que termine el job y ejecutá `systemctl --user disable --now stitch-ci.service`. GitHub sigue siendo el primer destino. Para actualizar el runner, reconstruí la imagen en otro directorio y reemplazá el disco base con el servicio detenido.
- Ejecutá `bun --no-env-file test src/pc-ci.test.ts src/original-pr.test.ts` y, con un entorno virtual temporal donde instalaste `tools/pc-ci/requirements.txt` (`python3 -m venv "$VENV" && "$VENV/bin/python" -m pip install -r tools/pc-ci/requirements.txt`), corré `PATH="$VENV/bin:$PATH" bun run test:pc-ci` (o `"$VENV/bin/python" -B -m unittest discover -s tools/pc-ci`) para probar sin conexión ni cambios externos.

## Tiempos por job

Instalá juntos `agent.py` y `timings.py` entre jobs y reiniciá el servicio. Desde ese momento, el agente registra eventos en el journal local sin guardar la configuración JIT. Para ver las últimas 24 horas o consultar los pasos de GitHub desde una fecha, ejecutá en la PC

```sh
python3 ~/.local/share/stitch-ci/timings.py
python3 ~/.local/share/stitch-ci/timings.py --since today --actions | jq .
```

Cada línea JSON identifica un runner. `total_s` va desde el registro JIT hasta la limpieza. Incluye `jit_s`, `prepare_s`, `vm_s`, `post_vm_s` y `cleanup_s`. El estado del host no garantiza que el job haya pasado. Si faltan eventos puede aparecer `incomplete`. Ampliá el período para incluir el inicio.

Con `--actions`, gh consulta cada ejecución una vez por informe y verifica el nombre y el ID del runner. `queue_s` mide desde la creación del job hasta su inicio, incluida la espera de recursos y el arranque. `vm_to_job_s` estima desde el lanzamiento de QEMU hasta el inicio según GitHub. Ambos se superponen. `job_s` y `steps` muestran ejecución y pasos. Si GitHub no devuelve una coincidencia única, se conserva el registro local.

Con el monitor activo, `vm_overlap_s` y `overlap_s` estiman segundos en modo limitado (`throttled`, con ráfagas de CPU) y suspendido (`paused`, también por memoria o telemetría). Incluyen recuperación. Ya forman parte del tiempo transcurrido y no miden ahorro potencial. Se usan transiciones del journal y marcas de GitHub con resolución de segundos. Eventos perdidos o relojes desfasados reducen la precisión.

## Logs de CI

El temporizador independiente actualiza un panel privado en `~/.local/share/stitch-ci/ci.html` cada 30 segundos. Abrilo en un navegador local. El panel muestra los últimos 30 runners y 150 eventos de las últimas 24 horas, con hasta 80 pasos por job. GitHub conserva la salida de consola completa. El panel enlaza al job y solo copia metadatos de pasos y eventos reconocidos. El caché de jobs finalizados evita repetir consultas. La captura de tiempos comienza al actualizar el agente.

Desde la raíz del repositorio, después de instalar el agente y con Bun en `~/.bun/bin/bun`, ejecutá

```sh
install -m 600 tools/pc-ci/ci_logs.py tools/pc-ci/timings.py src/ci-log.ts ~/.local/share/stitch-ci/
install -m 600 tools/pc-ci/stitch-ci-logs.service tools/pc-ci/stitch-ci-logs.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now stitch-ci-logs.timer
```

Para verlo en **Resumen → Logs de CI**, desplegá primero el worker con `/dashboard/ci` y después la UI. Verificá que sin sesión muestre el acceso privado y que `/dashboard/ci/data` devuelva 401. Recién entonces agregá `STITCH_SEND_CI_LOGS=1` a `host.env`. Cada actualización envía por el SSH configurado un informe JSON de hasta 500 KB al worker que lo reemplaza en el volumen privado. No se envían credenciales, consola ni líneas arbitrarias del journal. La vista marca datos desactualizados tras dos minutos. Quitá la variable para detener los envíos o ejecutá `systemctl --user disable --now stitch-ci-logs.timer` para detener la captura del panel. El último informe permanece hasta su reemplazo o eliminación.
