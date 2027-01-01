# Estado de producción en el panel

El temporizador del VPS consulta cada minuto la base local de Dokploy en modo de solo lectura. Comprueba los identificadores de las aplicaciones de producción y los repositorios de GitHub. Solo copia la hora de consulta, el repositorio, la rama, el modo automático y el estado y la fecha del último intento. El worker lee `deployments.json` desde su volumen de estado. No necesita acceso a Docker ni credenciales de Dokploy.

## Instalación manual en el VPS

Antes de pasar el worker de GitHub a GHCR, actualizá también el recolector. Para el worker admite la imagen `ghcr.io/franprince/stitch-orchestrator@sha256:<digest>` con la rama `develop` conservada y el despliegue automático apagado. Las demás aplicaciones requieren GitHub. El mapa de destinos usa el nombre completo del repositorio y el ID verificado de la aplicación. El panel solo muestra entradas de la lista `deployments` de `src/project-profiles.json` incluidas en el alcance activo.

Revisá el script y las dos unidades. Verificá los IDs de producción en Dokploy y el nombre del servicio de Docker Swarm que tiene montado `stitch-orchestrator-state`. Guardá estos tres valores en `/etc/stitch-deployments.conf`, propiedad de root con permisos 0600.

```ini
STITCH_APP=<ID de aplicación de stitch-worker>
DEPLOYMENT_TARGETS='{"franprince/stitch-orchestrator":"<ID de stitch-worker>","franprince/bookmark-save":"<ID de Bookmark Save>"}'
WORKER_SERVICE=<nombre del servicio de stitch-worker>
```

Desde esta carpeta en el VPS, con permisos de administración, instalá la versión revisada.

```sh
install -D -m 0644 collect.sh /usr/local/libexec/stitch-deployments
install -m 0644 stitch-deployments.service stitch-deployments.timer /etc/systemd/system/
systemctl daemon-reload
systemctl start stitch-deployments.service
systemctl enable --now stitch-deployments.timer
```

Comprobá el resultado de `systemctl show stitch-deployments.service -p Result` y compará ambas tarjetas con el último intento de cada aplicación en Dokploy. El resultado del despliegue es independiente de la salud actual del proceso. Para detener la actualización, ejecutá `systemctl disable --now stitch-deployments.timer`.

El recolector depende de las tablas de Dokploy `application` y `deployment`, del servicio `dokploy-postgres` y del acceso local de PostgreSQL en su contenedor. Si cambia el esquema, se interrumpe la consulta o hay dos réplicas durante una actualización, conserva la última lectura. El panel indica que perdió vigencia a los tres minutos. Si la aplicación cambió de repositorio o hay dos intentos con la misma fecha más reciente, el panel muestra **Sin datos**.
