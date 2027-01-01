# Revisiones locales de Nihongo

## Probar la selección automática del orquestador

Desde la raíz del orquestador, usá una copia Git local del proyecto que tenga la base y la punta que querés comparar. El número de PR sirve de etiqueta. Este ejemplo reproduce la integración histórica del #229 con su base original.

```sh
repo="$HOME/Documentos/repos/japanese-practice"
base=b1bb9965e1416f843de42080e6042c931ecf728c
head=43da1ef77ba53780de7e5f8202dd4efc5055299f
bun --no-env-file run review:local plan nihongo-renshuu "$repo" "$base" "229:$head"
```

`plan` determina el modelo sin llamar a proveedores. `review` envía el diff y los cambios concurrentes de la base al revisor seleccionado. No inicia el worker, no abre SQLite, no publica ni llama a las rutinas de integración. La CLI se ejecuta sin herramientas en un directorio temporal. Verificá `codex login status` con ChatGPT y `claude auth status` con la suscripción de Claude. La herramienta no pasa las claves de API del entorno.

```sh
mkdir -p data
dir=$(mktemp -d data/ensayo.XXXXXXXX)
bun --no-env-file run review:local review nihongo-renshuu "$repo" "$base" "229:$head" > "$dir/229.json"
bun --no-env-file tools/review-cost.ts "$dir/229.json"
```

La salida JSON incluye modelo, motivos de selección, huella de la evidencia, consumo declarado y decisiones. El estado de salida es 0 para aprobación, 2 para bloqueo confirmado, 3 para revisión manual y 1 ante un error de ejecución. La herramienta de costos da una línea por llamada, incluida la de Opus cuando corresponde.

| Cambio observado                                                                                                                                       | Selección                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| CSS simple, clases literales, textos visibles, traducciones sin perder claves ni variables, Markdown, sangría o reordenamiento de nombres en un import | Haiku                                                           |
| Lógica, cambios mixtos, tests, conflicto, archivos también modificados en la base, reintento o criterio de complejidad del worker                      | Codex CLI con GPT-6.3 Astra                                     |
| Propuesta de bloqueo de cualquiera de los dos                                                                                                          | Opus puede confirmarla, descartarla o pedir comprobación manual |

La selección depende del contenido de los parches. Las dos herramientas locales aplican el [criterio de archivos protegidos](../README.md#cómo-identifica-stitch-los-archivos-protegidos). Una ruta excluida, un diff truncado o un cambio concurrente en un archivo que requiere validar su contenido detienen la revisión. Para probar la lógica con proveedores simulados usá `bun --no-env-file test src/primary-review.test.ts src/worker-cli.test.ts tools`.

## Comparar manualmente varios modelos

Desde la raíz de `stitch-orchestrator`, usá Bun y un repositorio Git de Nihongo con los commits que querés revisar. Indicá el SHA completo de `develop` que se tomó como base y uno o dos pares `PR:HEAD_SHA`. El número de PR es una etiqueta. La herramienta no le consulta a GitHub a qué PR pertenece el SHA.

```sh
bun --no-env-file tools/review-local.ts preview "$repo" "$base" "231:$head231" "238:$head238"
bun --no-env-file tools/review-local.ts codex   "$repo" "$base" "231:$head231" "238:$head238"
bun --no-env-file tools/review-local.ts fable   "$repo" "$base" "231:$head231" "238:$head238"
```

| Opción                    | Qué hace                                                               |
| ------------------------- | ---------------------------------------------------------------------- |
| `preview`                 | Muestra el texto exacto que se enviaría, sin llamar a un modelo.       |
| `codex`                   | Ejecuta Codex CLI con la sesión de ChatGPT y su modelo predeterminado. |
| `haiku`, `sonnet`, `opus` | Usan el alias correspondiente en Claude Code.                          |
| `fable`                   | Pide explícitamente Claude Fable 5.2.                                  |

Cada ejecución con un modelo envía el texto a ese proveedor y consume cuota de la suscripción correspondiente. Verificá la sesión con `codex login status` o `claude auth status`. El comando aísla las variables del proceso, no pasa claves de API y falla si no reconoce la sesión. En Claude también comprueba el modelo declarado al terminar. Los alias y el modelo predeterminado pueden cambiar.

La salida estándar contiene la revisión. La huella SHA-256 del texto, la duración y el modelo que informa la CLI salen por stderr. Para comparar, repetí con los mismos argumentos y verificá que coincidan las huellas. Guardá los informes privados bajo `data/`, que Git ignora.

## Medir consumo y comparar costos

Con `--json` antes del nombre del revisor, la herramienta guarda en la salida la revisión, el modelo, la huella, la duración en milisegundos y el consumo informado por la CLI. En este modo se pide explícitamente GPT-6.3 Astra para Codex. Para Opus y Sonnet se registra la versión que devuelve Claude Code. Podés calcular los costos después, sin volver a usar las suscripciones.

```sh
mkdir -p data
dir=$(mktemp -d data/ensayo.XXXXXXXX)
bun --no-env-file tools/review-local.ts --json codex "$repo" "$base" "231:$head231" "238:$head238" > "$dir/codex.json"
bun --no-env-file tools/review-local.ts --json opus "$repo" "$base" "231:$head231" "238:$head238" > "$dir/opus.json"
bun --no-env-file tools/review-cost.ts "$dir"/*.json
```

`review-cost.ts` procesa los archivos localmente y devuelve una línea JSON por lote y modelo. Para estimar el promedio por PR de un modelo, sumá sus costos y dividí por la cantidad de PRs del conjunto. Cuando varios PRs comparten lote, la CLI mide su consumo conjunto. La herramienta falla si desconoce el precio, si faltan los conteos necesarios o si las escrituras no coinciden con el desglose.

- `apiNoCacheUSD` valora toda la entrada al precio base y suma la salida. Es la referencia común para comparar los modelos.
- `apiReportedCacheUSD` aplica el precio de lectura y el de escritura según la duración de la caché. Codex solo desglosa las lecturas. El resto de su entrada se valora al precio base. Las escrituras de una solicitud de API podrían costar más.
- `chatgptStandardCredits` estima el equivalente en créditos de ChatGPT a velocidad estándar. El razonamiento ya forma parte de la salida. Los dólares equivalentes y los créditos calculados no miden débitos de la cuenta.

Precios de referencia del 18 de diciembre de 2026 según [OpenAI](https://developers.openai.com/api/docs/pricing), [su política de caché](https://developers.openai.com/api/docs/guides/prompt-caching), [la tabla de créditos de ChatGPT](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business) y [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing). Verificá las tarifas antes de reutilizar los cálculos para otra fecha.

## Qué recibe cada modelo

Se compara el ancestro común con la punta de cada propuesta y se agregan los cambios de la base sobre esos mismos archivos. No se incluyen comentarios ni mensajes de integración. Los modelos trabajan sobre los diffs, sin ejecutar tests ni preparar una rama. Verificá los hallazgos en el código antes de usarlos para decidir un merge.

Se rechazan los lotes con archivos compartidos, binarios, más de 30 archivos o rutas excluidas. La reproducción histórica del #238 admite dos archivos de caché del lector solo para los SHA de base y propuesta fijados en el código. La regla del worker no cambia.

El comando corre en un directorio temporal. No inicia el servicio ni rutinas, no escribe en la cola y no publica resultados. `tools/` queda fuera de la imagen de producción. Para probarlo sin sesiones ni red, ejecutá `bun --no-env-file test tools/review-local.test.ts`.
