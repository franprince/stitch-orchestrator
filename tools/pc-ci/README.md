# Reintentos privados de Stitch

El worker comprueba los jobs de GitHub Actions tras la revisión. Si un job obligatorio de un repo privado falla sin ejecutar pasos ni recibir un runner, guarda el intento y los identificadores en SQLite. La espera libera capacidad para otros proyectos. Cuando se usa el PR original, el proyecto espera hasta dos horas desde el pedido de CI para iniciar otro lote y el worker sigue comprobando el resultado aunque venza ese plazo. Un cambio en `develop` exige otra revisión y un CI nuevo.

El servicio de usuario consulta esa cola por SSH una vez por minuto. Usa la sesión local de `gh` para confirmar la anotación de facturación de cada fallo, el workflow, la rama, la base y la punta. Solo entonces agrega `stitch-ci-pc`. Un fallo real conserva la corrección habitual. Cada job de la nueva ejecución usa una VM descartable, de a una, con una etiqueta exclusiva para esa ejecución y registro JIT del repositorio. Cada lote nuevo empieza en GitHub.

## Proyectos importados

La PC consulta `bun src/pc-queue.ts managed` en la réplica activa. Esa lista reúne los proyectos adicionales habilitados y las importaciones de Loops. Excluye al orquestador, los proyectos con integración propia y las pausas. El servicio atiende primero la cola normal y revisa cada proyecto nuevo o sin configurar aproximadamente cada 15 minutos mientras está libre.

Para repositorios de `franprince` con `develop`, sin CI de PR y con archivos de proyecto reconocidos, `enroll.py` propone únicamente `.github/workflows/stitch-ci.yml` desde `codex/managed-dependency-ci`. No toma ramas existentes, forks ni repositorios archivados. Conserva los workflows de publicación y programación. Si no puede determinar los eventos de un workflow, deja el repositorio intacto. La sesión local de `gh` necesita permiso para escribir workflows y gestionar PRs. Instalá PyYAML para distinguir los workflows ajenos al PR.

La PC guarda una reserva en `enrollment/PROYECTO.json` antes de crear la rama y otra en `enrollment/PROYECTO.merge` antes de integrar. Si se pierde la respuesta, inspeccioná GitHub y las reservas antes de intervenir. Para integrar exige que sigan vigentes la autorización, el único cambio, la base, la punta y el resultado de `Run project checks`. Una revisión pendiente, una modificación del PR o una base nueva detienen esa propuesta.

El respaldo privado funciona con la plantilla verificada de Bookmark Save y las nuevas instalaciones. Admite la instalación, PRs de Dependabot y ramas `stitch/` de Loops aprobadas. El worker y la PC comprueban la plantilla en la base y la punta para los PRs posteriores. Cambiar la plantilla requiere actualizar las versiones admitidas en `src/managed-ci.ts` y `agent.py` y comprobar las instalaciones existentes.

La plantilla comprueba si existen Go, Cargo, Rust, Make y el compilador de C cuando el repositorio los necesita. Instala las herramientas que falten dentro del runner descartable. Si un proyecto requiere otra versión o bibliotecas adicionales, la instalación queda pendiente hasta que pase su CI.

## Workflows propios

El comando de solo lectura `bun src/pc-queue.ts managed` devuelve también `fallback`, el conjunto activo de proyectos habilitados, importados y el propio orquestador. Solo una negativa de facturación comprobada en un repositorio privado admite la PC. Los repositorios públicos siguen en GitHub. Se mantienen el flujo de cuatro jobs de Asaichi, su release a main y las plantillas ya instaladas.

Cuando una importación privada usa workflows propios en `develop`, `native.py` inspecciona los archivos de la base sin ejecutar código local. Si son compatibles, propone en `codex/custom-pc-ci` un único commit con las rutas de runner y, cuando falte, el evento `labeled` limitado a las etiquetas de Stitch. Comprueba que el resto de la definición siga igual. La reserva local `native/PROYECTO.json` evita repetir una escritura ambigua. El servicio solo integra su propuesta original con base y punta vigentes, todos los jobs aprobados y sin revisiones ni comentarios pendientes. Una propuesta modificada o con base desactualizada queda sin integrar.

Se admiten hasta 12 workflows con jobs de PR en `ubuntu-latest` o `ubuntu-24.04`, nombres distintos y hasta 64 jobs por workflow, incluidas matrices estáticas simples. Se conservan los jobs exclusivos de push. Las rutas dinámicas o privilegiadas, los secretos explícitos, permisos de escritura en jobs de PR, entornos, filtros por archivos, anclas, llamadas reutilizables y `pull_request_target` quedan fuera de la adaptación automática. Los proyectos que requieran paquetes especiales deben instalarlos en sus pasos de CI. Si cambia el selector aprobado en `native.py`, actualizá las firmas de `src/native-ci.ts` y comprobá las versiones ya instaladas.

Se verifica cada intento rechazado y cada anotación antes de aplicar una sola etiqueta por grupo. Un intento con error real no habilita la PC. El worker conserva el conjunto de jobs durante la espera y comprueba cada resultado en la nueva ejecución. Solo se omiten jobs de publicación que la base limita explícitamente a push. Si un prerrequisito no arrancó por facturación, sus dependientes también deben ejecutarse en el reintento. La baja o pausa de un proyecto lo quita de la cola. El servicio usa la sesión local de GitHub para las propuestas de configuración y nunca entrega esa sesión al invitado.

## Releases de Asaichi Coffee

Para `asaichi-coffee` habilitado en `RELEASE_REPOS`, el worker puede ofrecer a la PC el último candidato verificado de `release/*` a `main`. La PC comprueba la rama, el PR abierto, los tres commits y el workflow de la punta contra el de `develop`. Antes de agregar la etiqueta comprueba la anotación de facturación de cada job fallido. Una respuesta perdida conserva la reserva por ejecución e intento.

La nueva ejecución debe incluir Verify, Security audit, Integration tests y Container image con la etiqueta exclusiva `stitch-pc-ID`. Todos deben ejecutarse con éxito para la misma base y punta. Una pausa, un cambio de commit, un fallo de pruebas o un intento ambiguo impiden usar ese resultado. Si la PC está desconectada, rige el plazo configurado para la release. Los pushes a `main`, el backup y las pruebas de producción siguen en GitHub.

Primero integrá el workflow de Asaichi en `develop`. Actualizá `agent.py` con el servicio local inactivo entre jobs, reiniciá el servicio y desplegá el worker. Para verificar sin publicar, usá `bun --no-env-file src/service.ts refresh-release asaichi-coffee 353` dentro del worker. Compará la ejecución inicial, sus anotaciones y los cuatro resultados de la nueva ejecución con los commits del PR. La verificación solo puede actualizar el PR de release existente.

## Instalar en Linux x86-64

Se necesitan KVM, QEMU con red de usuario, qemu-img, dosfstools, mtools, Python 3 con PyYAML, gh, SSH y systemd de usuario. La sesión del propietario necesita administrar runners de cada repo privado, leer checks y gestionar etiquetas. La cuenta SSH ya debe poder ejecutar Docker mediante sudo sin interacción. Verificá la clave del host antes de activar el servicio. No copies credenciales a la VM. La cuenta del host tiene acceso privilegiado y solo debe ejecutar archivos revisados. El invitado tiene Docker y sudo, así que sus reglas de red sirven de precaución adicional y no garantizan aislamiento de la LAN ante código hostil.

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
install -m 600 "$scripts/native.py" "$scripts/enroll.py" "$scripts/stitch-ci.yml" .
install -m 700 "$scripts/agent.py" "$scripts/vm.sh" .
install -m 644 "$scripts/stitch-ci.service" ~/.config/systemd/user/
printf 'STITCH_SSH=%s\n' 'usuario@servidor' >host.env
systemctl --user daemon-reload
systemctl --user enable --now stitch-ci.service
```

El comando remoto `bun src/pc-queue.ts` solo lee la cola de la réplica que monta `stitch-orchestrator-state`. La VM usa 4 vCPU, 6 GiB y una copia temporal sobre un disco virtual de 30 GiB. Al terminar se descarta el disco de cambios. No comparte el socket de Docker ni carpetas del host.

## Operación

- Verificá el servicio con `systemctl --user status stitch-ci.service` y `journalctl --user -u stitch-ci.service -n 30`. Revisá en Actions el run y cada job. El worker vuelve a comprobar los resultados antes del merge.
- Si hay una interrupción al poner la etiqueta, consultá el historial del PR y el archivo `dispatched/ID-INTENTO`. Se reserva antes del POST. No vuelvas a pedir el intento si GitHub ya registró la solicitud. Un job en cola en GitHub puede expirar si la PC se desconecta tras solicitarlo.
- Para desactivar el servicio, esperá a que termine el job y ejecutá `systemctl --user disable --now stitch-ci.service`. GitHub sigue siendo el primer destino. Para actualizar el runner, reconstruí la imagen en otro directorio y reemplazá el disco base con el servicio detenido.
- Ejecutá `bun --no-env-file test src/pc-ci.test.ts src/original-pr.test.ts` y `python3 -B -m unittest discover -s tools/pc-ci` para probar sin conexión ni cambios externos.
