# Separar el mantenimiento y programar actualizaciones

La instalación predeterminada sigue con un solo worker y despliegue manual. La separación y el temporizador se activan por separado. El merge de este cambio requiere un primer despliegue manual coordinado del backend y el panel.

## Servicios y límites

| Servicio            | Rol                             | Volumen en `/var/lib/stitch` | Responsabilidad                                                             |
| ------------------- | ------------------------------- | ---------------------------- | --------------------------------------------------------------------------- |
| `stitch-worker`     | `STITCH_WORKER_ROLE=projects`   | `stitch-orchestrator-state`  | Todos los proyectos seleccionados salvo el propio orquestador               |
| `stitch-maintainer` | `STITCH_WORKER_ROLE=maintainer` | `stitch-maintainer-state`    | Solo el orquestador, con el flujo existente de revisión, corrección y merge |
| `stitch-ui`         | Sin rol                         | Sin volumen                  | Panel del worker de proyectos                                               |
| PC                  | `stitch-worker.timer`           | Estado local de la PC        | Verificar, reservar, actualizar y comprobar el worker de proyectos          |

Ambos procesos usan la imagen del worker con digest fijo, una réplica por servicio, puerto interno 3180 y **Auto deploy** apagado. El rol predeterminado es `combined`. Un rol desconocido, un volumen asignado al otro rol o un proyecto ajeno presente al arrancar hacen fallar el arranque. El catálogo y la importación vuelven a aplicar la separación. Cada instalación tiene sesiones, cupos, pausas, historial y configuración propios. Ajustá la suma de los cupos al presupuesto compartido de los proveedores.

El maintainer usa su panel incluido en otro origen HTTPS y queda fuera de las escrituras del temporizador. Se actualiza manualmente al quedar libre. Conserva las condiciones de [PRs de Loop](../README.md#prs-de-loop), las revisiones manuales para otros PRs y los checks de la base y punta vigentes. El flujo no otorga permisos nuevos de merge.

## Primera instalación

1. Terminá los trabajos del orquestador, incluidas las revisiones de la PC. Pausá el proyecto, retiralo en **Loops → Elegir repositorios** y verificá que no figure como importado. Guardá un respaldo consistente del volumen antes del cambio de rol. No copies las reservas ni la base de datos del worker al maintainer.
2. En una ventana sin trabajo, instalá las imágenes verificadas del mismo commit con el [procedimiento manual](../AGENTS.md#dokploy-ghcr-worker-deployment-procedure-manual) y la [guía de la UI](dokploy-dashboard.md). Conservá los proyectos y permisos ya configurados. En `stitch-worker` fijá el rol `projects`. Usá origen Docker, rama `develop`, actualización de Swarm con parada previa y plazo de parada mayor a 15 segundos. Limitá su token de GitHub a los demás repositorios.
3. Creá `stitch-maintainer` con el volumen nuevo y el rol `maintainer`. Dejá vacíos `ENABLED_REPOS`, `BATCH_REPOS` y `RELEASE_REPOS`. El primer registro incluye el propio orquestador. Configurá `GITHUB_TOKEN` limitado a ese repo, `STITCH_ACCESS_TOKEN`, `GITHUB_OWNER`, `DASHBOARD_OWNER_ID`, `DASHBOARD_ORIGIN` y las credenciales OAuth propias `GITHUB_CLIENT_ID` y `GITHUB_CLIENT_SECRET`. Registrá el callback de ese origen en `/dashboard/callback`. Verificá el workspace y la rama `develop` en el panel del maintainer. Ambos servicios necesitan GitHub, Stitch y acceso al panel.
4. Verificá los dos registros y que cada `/health` devuelva HTTP 200. Confirmá el acceso, las rutinas y los permisos de cada servicio antes de habilitar las revisiones. Cuando la PC esté libre, actualizá [el agente de CI](../tools/pc-ci/README.md#dos-workers) y el servicio Codex. Usá `STITCH_SPLIT_WORKERS=1` en su archivo común `~/.local/share/stitch-ci/host.env`. Reiniciá ambos servicios. La PC comparte los cuatro turnos de revisión y responde a la cola que entregó cada pedido.
5. Para admitir la programación, fijá `STITCH_DEFERRED_UPDATES=1` únicamente en `stitch-worker` durante la instalación manual. Verificá el origen Docker por digest, la salud y la compatibilidad de la base con la versión anterior. Los cambios de esquema incompatibles requieren detener el temporizador antes de integrarlos y preparar una migración manual.

## Instalar el controlador

Usá la misma PC, cuenta, directorio, archivo `host.env` y permisos de lectura que el [temporizador de la UI](dokploy-dashboard.md#activación-después-del-merge). Ambos temporizadores comparten el bloqueo de `state/lock`. El usuario SSH también debe poder ejecutar el comando local de control por `sudo -n docker exec -u bun` en el worker. El control viaja por un socket Unix interno con permisos 0600. El cliente local de Dokploy necesita leer el estado y el historial de la aplicación, cambiar su imagen y desplegarla. El controlador usa [las operaciones de aplicación de Dokploy](https://github.com/Dokploy/dokploy/blob/canary/apps/dokploy/server/api/routers/application.ts) y envía solo el identificador y el nuevo `dockerImage` en [la actualización parcial](https://github.com/Dokploy/dokploy/blob/canary/packages/server/src/db/schema/application.ts). Conservá estas credenciales fuera de CI y de los contenedores.

Copiá desde un commit revisado y verificá primero el modo de lectura. El controlador solo aplica cambios con `--apply`, que figura en el servicio de usuario.

```sh
dir="$HOME/.local/share/stitch-ui"
install -d -m 700 "$dir" "$HOME/.config/systemd/user"
install -m 600 tools/pc-ci/{ui_release,ui_rollout,worker_rollout}.py "$dir/"
install -m 644 tools/pc-ci/stitch-worker.{service,timer} "$HOME/.config/systemd/user/"
(cd "$dir" && set -a && . ./host.env && python3 -IBu worker_rollout.py)
systemctl --user daemon-reload
systemctl --user enable --now stitch-worker.timer
journalctl --user -u stitch-worker.service -n 30
```

Cada minuto se compara la revisión en ejecución con los primeros padres de `develop`. Solo se aceptan merges comprobados de PRs. Una entrega exclusiva del panel o de documentación no reemplaza el worker. Un cambio mixto, del contrato HTTP compartido o del workflow de publicación requiere intervención manual. Los jobs reales de CI y publicación, el artefacto del intento, el digest del worker y la atestación deben corresponder al mismo SHA. La verificación de un PR en la PC no sustituye la publicación de una imagen atestada.

Un merge posterior puede desplazar la ejecución pendiente de `push` del commit elegido, que queda cancelada y sin imagen. En ese caso el controlador usa el primer merge posterior con checks completos. Los merges intermedios no cambian el backend. La imagen lleva el mismo backend y puede incluir cambios posteriores del panel incluido. El registro muestra `Cancelled push checks` con el workflow y el SHA.

## Operación

En **Worker → Estado** podés ver el último SHA verificado, los merges de backend acumulados, los proyectos pendientes y **Ver cambios**. La primera oportunidad sin trabajo permite desplegar. Después de 30 minutos deja de admitir nuevos lotes, tareas y revisiones para terminar los que están en curso. Los proyectos de **Esperando a** siguen recibiendo sus revisiones de la PC. Un release nocturno que vence durante la espera queda en cola y comienza después de la actualización. Un nuevo merge conserva la espera. **Actualizar al finalizar** adelanta ese límite. **Posponer 1 h** permite seguir tomando trabajo y posterga el despliegue una hora. Ningún botón interrumpe un trabajo ni saltea verificaciones.

Una pausa global, un envío incierto, una reserva, un CI, un lote o una publicación activa pueden aplazar el cambio. Revisá el proyecto indicado antes de reanudarlo. Si pasa una hora sin admitir trabajo y el worker sigue ocupado, vuelve a admitirlo durante 30 minutos y después repite el intento. El ciclo continúa mientras el controlador confirme la versión y el trabajo no termine. La primera oportunidad sin trabajo permite desplegar en cualquier momento. Si pasan cinco minutos sin que la PC confirme la versión antes de reservarla, vuelve a admitir trabajo. Una vez reservada, SQLite protege la cola incluso después del reinicio. Durante ese intervalo las escrituras del panel devuelven HTTP 503 y la salud comprueba la lectura del estado. Las sesiones en memoria se pierden al reiniciar. Tras comprobar contenedor, digest, revisión, rutas públicas y reserva se reanudan los ciclos.

## Recuperación

- Ante un fallo confirmado de despliegue o de salud, el controlador restaura el digest anterior, verifica su estado y libera la reserva. Evita reintentar el SHA revertido.
- Si falla una comprobación antes de enviar el despliegue, Dokploy no recibe ninguna solicitud de despliegue. El controlador vuelve a seleccionar el digest anterior y libera la reserva, en ese ciclo o en el siguiente. Antes de una restauración, reintenta la comprobación en el siguiente ciclo.
- Si ningún merge tiene checks completos, el servicio falla con `No completed push checks for the worker candidate`. Volvé a ejecutar en GitHub los workflows de la punta de `develop` o esperá el próximo merge.
- Si se interrumpe una solicitud, el siguiente ciclo consulta el historial por el título `Stitch worker <token>` o `Stitch worker <token> rollback`. Un resultado incierto o un cambio manual dejan la operación pendiente. No repitas el despliegue sin identificar la operación anterior.
- Para intervenir, detené el temporizador con `systemctl --user disable --now stitch-worker.timer` y esperá a que termine el servicio. Contrastá `state/worker-attempt.json` con el historial, la réplica, el volumen, el digest y la salud. Si se perdió la respuesta y el estado coincide, reanudá el temporizador para conciliarlo. Si se resolvió manualmente, confirmá que no queda ninguna operación en curso antes de liberar la reserva con `sudo -n docker exec -u bun <contenedor> bun --no-env-file src/worker-rollout.ts reverted <sha-candidato> <token>` para una restauración, o `done` para la versión nueva verificada. Archivá el intento resuelto antes de reactivar el temporizador.
- Para volver al modo combinado, detené ambos procesos y el temporizador, reconciliá los trabajos y restaurá el respaldo previo a la separación con su configuración. Revisá los cambios posteriores al respaldo antes de volver a habilitar escrituras. Nunca conectes ambos roles al mismo volumen.

## Prueba local

Con las imágenes de prueba del [worker](../AGENTS.md#local-container-build-and-smoke-check) y del [panel](../AGENTS.md#independent-dashboard-deployment), ejecutá `bash tools/smoke-worker.sh` y `bash tools/smoke-dashboard.sh`. La primera prueba usa dos contenedores sin red, datos ficticios y un volumen temporal. Una reserva de CI impide el reinicio. Después se reemplaza el contenedor por otro de la misma imagen y se comprueba que conserva el bloqueo hasta la confirmación y que el maintainer sigue activo. Las pruebas de Python simulan Dokploy, la pérdida de respuesta y la reversión.
