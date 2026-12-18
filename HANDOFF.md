# Handoff · 17 de diciembre de 2026

## Pedido vigente

Completar la verificación HTTPS de stitch.franprince.dev y agregar un dashboard privado para PRs abiertos, revisados, rechazados y modificados, con release manual desde la misma cola que usa el proceso nocturno. No exponer secretos, nombres de repos privados ni acciones en la página pública. Actualizar este documento al entregar.

## Estado inicial antes del dashboard

- Repo privado franprince/stitch-orchestrator, clon local /home/fran/Documentos/repos/stitch-orchestrator. La rama de despliegue es develop, aunque GitHub tiene otra rama predeterminada. Último commit de la página de estado 5cef2ba. Se pidió despliegue y alta de dominio HTTPS, falta verificarlo. Hay 21 tests.
- En Dokploy, proyecto Stitch Orchestrator, app stitch-worker, una réplica, puerto interno 3180, volumen /var/lib/stitch, SQLite queue.sqlite. Auto deploy apagado. Preservar las variables existentes y el volumen en cada actualización. No imprimir valores de .env ni incluirlos en Docker o git. El token fine-grained vence el 17 de marzo de 2027. Se configuró para cinco repos, el worker solo procesa cuatro.
- El archivo src/service.ts ejecuta un ciclo cada dos minutos. src/worker.ts agrupa PRs stitch/ contra develop, recibe una rama claude/stitch-ID, valida sesión y archivos y exige CI antes del squash. src/releases.ts usa 23:00 de Argentina y crea release/* desde develop a main, exige CI, integra y monitorea el SHA de producción. El usuario aprobó la automatización. El comando bun run release REPO VERSION se ejecuta en el contenedor. La base local es independiente.
- BATCH_REPOS incluye solo nihongo-renshuu. RELEASE_REPOS incluye nihongo-renshuu y asaichi-coffee. Spoty tiene CI desactivado, Brave no tiene main ni CI, Asaichi solo valida PRs a main. No cambiar en bloque los PRs previos de Spoty sin autorización explícita. No debilitar las protecciones. No habilitar auto-merge del propio orquestador. Stitch Loop OAuth sigue opcional y sin credenciales.
- Piloto #255 cerrado por cambio de SHA original. El primer lote del VPS abrió #256 en Nihongo. Revisar estado en vivo. Los estados hold y failed no equivalen a rechazos. No inferir correcciones solo por el SHA del squash. La tabla jobs representa una vista parcial de candidatos y batches contiene JSON de los lotes. Consultar GitHub para tener recuentos fieles y aclarar el alcance temporal. No inventar datos históricos.
- Para publicar, probar con bun test, subir develop sin forzar, desplegar en Dokploy, verificar logs y HTTPS. Mantener las peticiones de release autenticadas y protegidas contra CSRF. No iniciar una release real solo para probar el formulario.

## Actualización del dashboard

El acceso privado usa src/dashboard.ts, src/page.ts y src/metrics.ts. /health y / siguen públicos. Los datos de GitHub se sincronizan por GraphQL con la misma credencial y se guardan en SQLite. Los pedidos manuales se encolan en la misma tabla releases, sin endpoints para forzar un merge. Probar autenticación, filtros, origen y confirmación sin crear releases de producción de prueba. El secreto local no debe publicarse.

## OAuth y ampliación a cuatro proyectos

El panel usa GitHub OAuth con PKCE, sin permisos sobre repos y con ID numérico permitido. La credencial del worker es independiente. No guardar secretos en el repo. Ver README para la configuración. Los PRs de CI son Nihongo #258, Asaichi #319, Spoty #265 y Brave #224. Confirmar los merges en develop y consultar BATCH_REPOS y RELEASE_REPOS en Dokploy para ver la habilitación efectiva. Los PRs antiguos contra main se dejan intactos. Verificar la primera publicación nocturna en los logs, en particular el cambio de workflows en main. No ampliar permisos automáticamente.

## Verificación del 17 de diciembre

Los cuatro PRs de CI se integraron en develop con checks exitosos. Spoty pasó con Bun 1.4.5 y el contexto Docker aislado incluye build-id.sh. Verificado el acceso real con la identidad de GitHub del propietario. Asaichi y Spoty tienen autoDeploy desde main. El smoke de Asaichi verifica disponibilidad pero puede responder la versión anterior. La primera release sigue pendiente de comprobación. El PR de Stitch #248 de Nihongo fue cerrado tras integrar #257. No clasificar cierres de este tipo como rechazos. El envío a Stitch está inactivo sin OAuth de Google y workspaces. La API documentada permite contextos y tareas, sin una operación para ejecutar a demanda un loop existente.

## Panel de control por lotes

La vista privada usa `src/page.ts` y los recursos locales de `src/ui/`. El mapa agrupa por intento con los datos de `batches` y cruza cada entrada con el repositorio, número de PR y SHA exactos. El detalle conserva intentos anteriores y muestra el modelo seleccionado si el worker lo registró. Una integración en develop y una release a main son operaciones separadas.

`bun run preview` permite probar el panel con ejemplos locales. El servidor de producción conserva OAuth, origen y CSRF. La actualización de datos de `/dashboard/data` requiere sesión. Se verificaron las interacciones en Chromium con datos de ejemplo, sin crear releases reales. El despliegue de stitch-worker desde develop reinicia el proceso e invalida las sesiones anteriores.

## Prevención de la pausa de cbce499

El lote original de Nihongo se reencoló con los dos blobs comprobados y se retiró RECHECK_BATCH de Dokploy. Los lotes futuros comprueban automáticamente la equivalencia limitada de un test según README.md y src/equivalence.ts. Se reprodujo la comparación con el commit 46eee84852cf85e55a7ef8059d31299a4e0b0db0 y su padre. No confundir la validación del resultado con un merge exitoso. Buscar el nuevo ID del lote en el panel cuando haya cupo de revisión.
