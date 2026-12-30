# Desplegar el panel sin reiniciar el worker

Usá dos destinos independientes en **Stitch Orchestrator → production**. La instalación existente puede seguir sirviendo el sitio completo hasta que se active la ruta de la UI.

| Destino                              | Imagen en `ghcr.io/franprince/stitch-orchestrator` | Puerto interno | Estado                                                                                       |
| ------------------------------------ | -------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------- |
| Aplicación existente `stitch-worker` | Commit del worker, sin prefijo                     | 3180           | Una réplica, volumen existente `/var/lib/stitch`, sesiones, OAuth, credenciales, API y lotes |
| Compose independiente `stitch-ui`    | `ui-<commit>`                                      | 3181           | Sin volúmenes ni credenciales de proveedores. Lee el snapshot de cada sesión                 |

Después del merge en `develop`, **Container release** prueba las dos imágenes, las publica por separado y registra sus digests y comprobantes de procedencia. El tag `develop` sigue correspondiendo al worker. Mantené **Auto deploy** desactivado en ambos destinos. Seleccioná por digest y verificá la procedencia antes de usar cada imagen.

Para aislar los PRs del orquestador, seguí la [guía de mantenimiento y despliegue diferido](deferred-worker.md). El maintainer usa otro origen y volumen. El panel existente conserva su conexión a `stitch-worker`.

## Primera activación

1. Conservá la aplicación `stitch-worker`, su dominio HTTPS, DNS, certificado, variables, almacenamiento y una sola réplica. El worker actual ya ofrece `GET /dashboard/data`. No hace falta actualizarlo para activar un panel compatible. Verificá que el endpoint responda 401 sin sesión y que el panel actual funcione con tu sesión.
2. Identificá el nombre DNS interno real del servicio del worker en la red compartida con Traefik. El nombre visible en Dokploy puede diferir del DNS. Confirmá que ambos servicios puedan usar `dokploy-network`. Si la instalación usa otra red, adaptá las referencias de red del Compose a la que ya usa el worker. El origen debe apuntar al worker de confianza porque recibe la cookie de sesión.
3. Creá un recurso **Docker Compose** separado para `stitch-ui` con [deploy/dokploy-ui.yml](../deploy/dokploy-ui.yml), desde el repo en `develop` o como Compose directo. Usá el mismo servidor y las credenciales de lectura de GHCR del registro. El archivo usa [etiquetas de Traefik en Compose](https://docs.dokploy.com/docs/core/docker-compose/example). Evitá agregar otro dominio desde la interfaz de Dokploy o generar otra regla para todo el host.
4. En el resumen de la ejecución de **Container release**, copiá el digest de **UI image**. Verificá la referencia completa y configurá las dos variables del proyecto Compose. Este ejemplo usa valores que hay que sustituir.

```sh
STITCH_UI_DIGEST='sha256:<64 caracteres hexadecimales del digest UI>'
STITCH_WORKER_ORIGIN='http://<dns-interno-del-worker>:3180'
export STITCH_UI_DIGEST STITCH_WORKER_ORIGIN
gh attestation verify "oci://ghcr.io/franprince/stitch-orchestrator@${STITCH_UI_DIGEST}" --owner franprince
docker compose -f deploy/dokploy-ui.yml config --quiet
```

5. Anotá el identificador de la tarea activa del worker y un lote en curso. Desplegá manualmente **solo** `stitch-ui`. Su control interno `GET /health` en 3181 exige que el worker responda 401 a una consulta anónima del snapshot. Si falla, revisá la resolución de DNS, el puerto, la red y la configuración de OAuth del worker. El estado público `/health` conserva el significado del ciclo del worker.
6. Confirmá que la regla HTTPS de la UI tenga [prioridad](https://doc.traefik.io/traefik/reference/routing-configuration/http/routing/rules-and-priority/) sobre la regla general. Solo captura GET y HEAD de `/dashboard`, `/assets/inter.woff2` y `/assets/observatory.png`. Todas las demás rutas, incluidas `/dashboard/data`, `/dashboard/login`, `/dashboard/callback`, las acciones POST, `/` y `/health`, siguen en el worker.

```sh
curl -fsS -D - -o /dev/null https://stitch.franprince.dev/dashboard | grep -i '^x-stitch-ui: standalone'
curl -sS -o /dev/null -w '%{http_code}\\n' https://stitch.franprince.dev/dashboard/data
curl -fsS https://stitch.franprince.dev/health
```

La UI sirve CSS y JavaScript con nombres derivados del contenido en `/dashboard?asset=<nombre>`. Conservá el parámetro en el proxy y en la clave de caché. El worker y la vista previa sirven sus propias versiones en `/assets/<nombre>`. Al actualizar, recargá el panel si una pestaña solicita una versión anterior y recibe 404. Solo los recursos versionados se almacenan como inmutables durante un año. El HTML y los datos privados del panel quedan fuera de la caché.

Esperá la cabecera de la UI, un 401 y el estado del worker, respectivamente. Recargá el panel con la sesión anterior, abrí el lote y comprobá la continuidad del estado, el cupo, los ciclos y la identidad de la tarea. La UI devuelve 503 si falla la lectura autenticada o faltan datos esenciales. Una sesión vencida vuelve a la pantalla de acceso.

## Cambios posteriores y reversión

- Para cambios de presentación compatibles, actualizá solo `STITCH_UI_DIGEST` y desplegá el Compose. Durante la sustitución puede haber una carga fallida o aparecer la versión anterior. Los lotes y las acciones del worker continúan. Las pestañas abiertas incorporan el nuevo panel al recargar.
- Para revertir, restaurá el digest anterior de la UI o detené únicamente ese Compose. Al retirarse su regla, el worker vuelve a servir el panel incluido en su imagen. Verificá la cabecera y las rutas de nuevo.
- Si cambia el contrato de la API, mantené compatibilidad con los clientes abiertos y el panel anterior. Publicá primero el backend compatible en una ventana de mantenimiento y después la UI. Reiniciar el worker invalida sesiones en memoria y puede interrumpir su ciclo. La separación protege los despliegues exclusivos de la UI.

## Prueba local sin credenciales

```sh
docker build -t stitch-orchestrator:smoke .
docker build -f Dockerfile.ui -t stitch-ui:smoke .
bash tools/smoke-dashboard.sh
```

La prueba usa una red Docker interna sin publicar puertos. En un contenedor temporal ejecuta un ciclo real de `Worker` con SQLite, una sesión de prueba y respuestas simuladas de GitHub. Inyecta una UI que responde 503 y usa el controlador real con un sustituto local de Dokploy para restaurar la UI sana mientras el lote pasa de `merging` a `closing` y después a `done`. Comprueba la misma sesión, el mismo arranque del worker, una única reserva y un solo cierre. La prueba en producción requiere activar el enrutamiento y comprobar las rutas públicas.

## Despliegue automático de stitch-ui

El temporizador de usuario de la PC revisa la punta de `develop` cada minuto. Funciona separado de CI y del worker. GitHub Actions sigue publicando las dos imágenes sin credenciales del VPS. Si la PC está apagada, al volver busca el último cambio de la imagen de UI en la historia del primer padre de la punta vigente. Una pestaña abierta necesita recargarse para incorporar el código nuevo.

- Se exige un PR integrado con commit de merge de dos padres. Se compara el árbol completo con el primer padre, incluidas eliminaciones y ambos lados de un cambio de nombre. [La lista permitida](../tools/pc-ci/ui_release.py) incluye `src/page.ts`, los scripts propios del panel, estilos del panel, ilustraciones, íconos y recursos. Pueden acompañarlos documentación, las pruebas del dashboard y declaraciones de globals de `batch-map.js` en Biome.
- Documentación o pruebas solas, pushes directos, backend, API, lógica compartida, configuración, CI y cambios mixtos quedan fuera. Si hay un cambio mixto pendiente que afecta a la imagen del panel, hace falta desplegarlo manualmente antes de retomar la automatización. Si un merge posterior solo tocó archivos ajenos a la imagen, se conserva el candidato pendiente y se comprueba que sus archivos de construcción y ejecución coincidan con los de la punta actual. Se usa el digest del merge exclusivo de UI. Un cambio de punta durante la comprobación interrumpe el intento y obliga a reevaluar en el próximo ciclo.
- Se comprueban los jobs reales de CI y Container release para el push, el artefacto del intento, el digest de UI y la procedencia para ese SHA y workflow. Mientras los jobs siguen en cola o en ejecución, vuelve a comprobarlos en el siguiente ciclo. Un job omitido, otra punta o una firma inválida impiden el despliegue.
- El controlador exige que la UI actual esté sana y corresponda a su digest, que el Compose directo coincida con la copia revisada y que ambos destinos tengan auto deploy apagado. Antes de cambiar `STITCH_UI_DIGEST`, la PC solicita al Docker del VPS la descarga por digest y verifica la etiqueta de revisión contra el SHA del merge. Si falla la descarga, la configuración anterior sigue intacta. Comprueba el historial por identificador del pedido, el digest y revisión del contenedor, la salud de Docker y las tres rutas públicas de la primera activación. Compara el ID, arranque y contador de reinicios del worker.
- Ante un fallo confirmado del deploy o de las comprobaciones posteriores, restaura y verifica el digest anterior. Si no puede confirmar el resultado, detecta otra operación o falla la reversión, deja el intento pendiente para conciliación. Nunca reinicia el worker. La verificación pública usa la pantalla de acceso y deja los datos privados protegidos.

### Activación después del merge

1. Verificá y desplegá manualmente la imagen de UI del merge inicial, que incluye cambios mixtos de herramientas y ayuda. Confirmá la base sana según la primera activación. Si el registro rechaza la descarga de Compose, ejecutá en el VPS `sudo -n docker pull "ghcr.io/franprince/stitch-orchestrator@${STITCH_UI_DIGEST}"` con el digest de UI verificado antes de desplegar. Dejá el worker intacto.
2. En la PC con Python 3, systemd de usuario, Git, sesión de `gh` con verificación de atestaciones, acceso de lectura a GHCR, SSH con host conocido y el CLI local de Dokploy configurado, instalá una copia revisada desde la raíz. El controlador usa el cliente del plugin Dokploy 1.0.0. Volvé a revisar y copiar los archivos si cambia el controlador, el plugin o el Compose.

```sh
dir="$HOME/.local/share/stitch-ui"
install -d -m 700 "$dir" "$HOME/.config/systemd/user"
install -m 600 tools/pc-ci/ui_release.py tools/pc-ci/ui_rollout.py deploy/dokploy-ui.yml "$dir/"
install -m 644 tools/pc-ci/stitch-ui.service tools/pc-ci/stitch-ui.timer "$HOME/.config/systemd/user/"
```

3. Creá `$dir/host.env` con permisos 0600 y estos valores locales. El usuario SSH de la PC necesita ejecutar con `sudo -n` los comandos `docker ps`, `docker inspect`, `docker pull` y `docker image inspect`. Verificá que el Docker del VPS pueda leer la imagen de GHCR con ese usuario y sudo. Dokploy puede usar un acceso diferente. Dejá desactivada la descarga forzada de imágenes en el Compose para que use el digest ya descargado. Usá una sola instalación activa. No incluyas tokens ni claves en este archivo.

```ini
STITCH_SSH=<destino SSH del VPS>
DOKPLOY_CLI=<ruta absoluta al cli.py de Dokploy>
ENV_ID=<environmentId de production>
UI_ID=<composeId de stitch-ui>
UI_PROJECT=<appName de ese Compose>
WORKER_ID=<applicationId de stitch-worker>
WORKER_SERVICE=<appName del worker en Swarm>
```

4. Probá la copia sin escrituras en Dokploy. Activá el timer después de comprobar el resultado.

```sh
(cd "$dir" && set -a && . ./host.env && python3 -IBu ui_rollout.py)
systemctl --user daemon-reload
systemctl --user enable --now stitch-ui.timer
journalctl --user -u stitch-ui.service -n 30
```

Si también instalaste el [controlador de proyectos](deferred-worker.md), usá el mismo directorio de estado. Ambos temporizadores esperan a que el otro termine de recuperar cualquier despliegue interrumpido. Un cambio del worker todavía en cola permite actualizar el panel.

Para pausar la UI, ejecutá `systemctl --user disable --now stitch-ui.timer`. Si también instalaste `stitch-worker.timer`, detenelo con `systemctl --user stop stitch-worker.timer`. Antes de intervenir, esperá a que terminen los servicios y [conciliá los registros de los dos temporizadores](deferred-worker.md#recuperación). El archivo `state/attempt.json` registra el último intento sin credenciales. Una interrupción se concilia por el título `Stitch UI <token>` o `Stitch UI <token> rollback`. El servicio espera hasta diez minutos por consulta de historial y hace hasta veinte comprobaciones de salud. Una reversión verificada deja un error en el diario y evita reintentar ese SHA. Si queda una operación sin confirmar, revisá el historial en Dokploy, los dos digest y la salud de ambos servicios. Solo después de resolverla manualmente, archivá el archivo de intento con el temporizador detenido y verificá que la punta sea segura antes de reactivarlo.

### Archivos de revisión del panel

La imagen de UI incluye los recursos de `src/review/ui/`. Los cambios que afecten al contrato del panel y al worker requieren desplegar las dos imágenes verificadas del mismo commit. El temporizador reconoce esa carpeta como entrada de la imagen y reserva los cambios de lógica para despliegue manual.
