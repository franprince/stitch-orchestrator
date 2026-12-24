# Desplegar el panel sin reiniciar el worker

Usá dos destinos de despliegue manual en **Stitch Orchestrator → production**. La instalación existente puede seguir sirviendo el sitio completo hasta que se active la ruta de la UI.

| Destino                              | Imagen en `ghcr.io/franprince/stitch-orchestrator` | Puerto interno | Estado                                                                                       |
| ------------------------------------ | -------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------- |
| Aplicación existente `stitch-worker` | Commit del worker, sin prefijo                     | 3180           | Una réplica, volumen existente `/var/lib/stitch`, sesiones, OAuth, credenciales, API y lotes |
| Compose independiente `stitch-ui`    | `ui-<commit>`                                      | 3181           | Sin volúmenes ni credenciales de proveedores. Lee el snapshot de cada sesión                 |

Después del merge en `develop`, **Container release** prueba las dos imágenes, las publica por separado y registra sus digests y comprobantes de procedencia. El tag `develop` sigue correspondiendo al worker. Mantené **Auto deploy** desactivado en ambos destinos. Seleccioná por digest y verificá la procedencia antes de usar cada imagen.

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

La prueba usa una red Docker interna sin publicar puertos. En un contenedor temporal ejecuta un ciclo real de `Worker` con SQLite, una sesión de prueba y respuestas simuladas de GitHub. Reemplaza el contenedor del panel mientras el lote pasa de `merging` a `closing` y después a `done`. Comprueba la misma sesión, el mismo arranque del worker, una única reserva y un solo cierre. La prueba en producción requiere activar el enrutamiento y comprobar las rutas públicas.
