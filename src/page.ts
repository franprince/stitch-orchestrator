import { reviewHelp } from "./review/ui/help";
import { avatar, rocket } from "./ui/art";
import { brand, dashboardAssets, frame, gatePage } from "./ui/frame";
import { icon } from "./ui/icons";
import type { DashboardSnapshot } from "./ui/snapshot";

export function loginPage(
  error: boolean,
  stylesheet = dashboardAssets.commonCss.path,
  next?: string,
) {
  const loginHref =
    next === "/dashboard/ci" ? "/dashboard/login?next=%2Fdashboard%2Fci" : "/dashboard/login";
  return gatePage(
    "Acceso",
    `<h1>Panel privado</h1>
    <p>Usá tu cuenta autorizada para ver la actividad de los proyectos y gestionar releases.</p>
    ${error ? '<p role="alert">No se pudo verificar el acceso. Volvé a iniciar sesión con la cuenta autorizada.</p>' : ""}
    <a class="btn primary" href="${loginHref}">Ingresar con GitHub →</a>`,
    '<a href="/">← Estado del servicio</a>',
    false,
    stylesheet,
  );
}

export function errorPage(
  title: string,
  heading: string,
  message: string,
  stylesheet = dashboardAssets.commonCss.path,
) {
  return gatePage(
    title,
    `<h1>${heading}</h1>
    <p role="alert">${message}</p>
    <a class="btn primary" href="/dashboard">Volver al panel →</a>`,
    '<a href="/">← Estado del servicio</a>',
    false,
    stylesheet,
  );
}

const compact = (html: string) => html.replace(/>\n[ \t]+</g, "><").replace(/\n[ \t]+/g, "\n");

const navigation = compact(`<aside id="sidebar">
  <div class="side-brand flex"><a class="home" href="#resumen" aria-label="Stitch Orchestrator · Resumen">${brand}</a>
  <button class="quiet" id="close-nav" aria-label="Cerrar navegación">${icon("close")}</button></div>
  <nav aria-label="Panel">
    <a href="#resumen" title="Resumen">${icon("dashboard")}<span>Resumen</span></a>
    <a href="#tareas" title="Tareas">${icon("tasks")}<span>Tareas</span></a>
    <a href="#prs" title="Pull requests">${icon("pull")}<span>Pull requests</span><small id="sidebar-count"></small></a>
    <a href="#loops" title="Loops">${icon("refresh")}<span>Loops</span></a>
    <a href="#releases" title="Releases">${icon("rocket")}<span>Releases</span></a>
  </nav>
  <div id="scope-links"></div>
  <button id="worker" aria-haspopup="dialog">
    <span class="flex">${icon("cpu")}Worker<span class="dot"></span></span>
    <span id="worker-meter" aria-hidden="true"></span>
    <span class="flex"><span id="worker-label"></span><span id="worker-used"></span></span>
  </button>
  <a href="#configuracion" id="settings-link" title="Configuración">${icon("gear")}<span>Configuración</span></a>
</aside>`);

const loops = `<section id="loop-panel" aria-label="Stitch Loop" hidden>
  <aside class="card">
    <div class="loop-overview">
      <h2>Loops por proyecto</h2>
      <p id="loop-capacity"></p>
      <p id="loop-metric"></p>
    </div>
    <div id="loop-groups"></div>
    <select id="loop-select" aria-label="Loop"></select>
  </aside>
  <section class="card loop-work">
    <div class="toolbar flex">
      <div class="switch flex" id="loop-tabs" role="group" aria-label="Estado de las tareas"></div>
      <div class="search flex">
        <label class="search-field flex" for="loop-search">${icon("search")}
          <input type="search" id="loop-search" placeholder="Buscar en loops" aria-label="Buscar en loops" aria-keyshortcuts="/" autocomplete="off">
        </label>
        <kbd>/</kbd>
        <button class="search-clear" id="loop-search-clear" type="button" aria-label="Limpiar búsqueda" title="Limpiar búsqueda" hidden>${icon("close")}</button>
      </div>
    </div>
    <div id="loop-alerts" role="status"></div>
    <div id="loop-review-banner" class="flex" role="status" hidden></div>
    <div id="loop-advisor" class="flex" hidden></div>
    <div id="loop-history" class="flex" hidden></div>
    <div id="loop-selection" class="flex" hidden></div>
    <div id="loop-list"></div>
    <footer class="pagination flex">
      <span id="loop-count" aria-live="polite"></span>
      <div class="flex">
        <button class="btn" id="loop-prev" aria-label="Página anterior de loops">${icon("prev")}</button>
        <span id="loop-page"></span>
        <button class="btn" id="loop-next" aria-label="Página siguiente de loops">${icon("next")}</button>
      </div>
    </footer>
  </section>
</section>`;

const flow = `<section class="card" id="workspace" aria-label="Actividad">
  <div class="toolbar flex">
    <div class="flex workspace-heading">
      <h2 id="heading" tabindex="-1">Merges en GitHub</h2><span class="section-count" id="merge-count" hidden></span>
      <button class="quiet" data-help data-help-topic="lotes" aria-haspopup="dialog" aria-label="Cómo funciona el orquestador" title="Cómo funciona el orquestador">${icon("info")}</button>
      <button class="dependabot-chip" id="dependabot-active" type="button" aria-haspopup="dialog" hidden><span class="dot" aria-hidden="true"></span><span id="dependabot-active-label">Dependabot activo</span></button>
    </div>
    <div class="switch flex" id="modes" role="group" aria-label="Diagnóstico de integraciones" hidden>
      <button id="groups">Intentos</button>
      <button id="map-failed" hidden>Fallidos <span id="failed-count"></span></button>
      <button id="loose">Sin asignar <span id="loose-count"></span></button>
    </div>
    <div class="switch flex" id="pr-lists" role="group" aria-label="Listas de pull requests" hidden>
      <button id="unmerged">Sin integrar <span id="unmerged-count"></span></button>
      <button id="integrated">Integrados <span id="integrated-count"></span></button>
    </div>
    <button class="btn" id="unblock" aria-haspopup="dialog" title="Conflictos, bloqueos y revisiones manuales que podés gestionar en todas las páginas" hidden>${icon("layers")}Desbloquear PRs <span></span></button>
    <details id="processing" class="menu" hidden>
      <summary class="btn" id="processing-trigger"><span id="processing-title">Procesamiento</span>${icon("down")}</summary>
      <div class="popover" id="processing-options" role="group" aria-label="Filtrar PRs por procesamiento"></div>
    </details>
    <div class="flex tools">
      <div class="search flex">
        <label class="search-field flex" for="search">${icon("search")}
          <input type="search" id="search" placeholder="Buscar PR o autor" aria-label="Buscar por PR, proyecto, autor o rama" aria-keyshortcuts="/" autocomplete="off">
        </label>
        <kbd>/</kbd>
        <button class="search-clear" id="search-clear" type="button" aria-label="Limpiar búsqueda" title="Limpiar búsqueda" hidden>${icon("close")}</button>
      </div>
      <label id="list-sort" class="sort-picker btn" title="Ordenar">
        <span class="sort-prefix">Orden:</span>
        <span id="order-label">Más recientes</span>
        ${icon("down")}
        <select id="order" aria-label="Ordenar">
          <option value="">Más recientes</option>
          <option value="old">Más antiguos</option>
        </select>
      </label>
      <details id="filters" class="menu">
        <summary class="btn" aria-label="Filtros" title="Filtros">${icon("filters")}<span id="filters-label">Filtros</span></summary>
        <div class="filter-backdrop" id="filters-backdrop" aria-hidden="true"></div>
        <div class="popover" id="filters-sheet">
          <div class="filter-sheet-handle" aria-hidden="true"><span></span></div>
          <div class="filter-sheet-header">
            <h2 id="filters-title">Filtros</h2>
            <button class="quiet" id="filters-close" type="button" aria-label="Cerrar filtros">${icon("close")}</button>
          </div>
          <div class="filter-sheet-body">
            <label id="batch-filter">Estado del intento
            <select id="stage">
              <option value="">Todos</option><option value="active">Con turno activo</option>
              <option id="waiting-stage" value="pending">En espera y en cola</option>
              <option value="hold">Inspección manual</option><option value="done">Integrado</option>
              <option value="recovering">Recuperación en cola</option>
              <option value="observing">En observación</option>
              <option value="discarded">Descartado</option>
              <option value="waiting">En espera automática</option>
              <option value="requeued">En cola</option>
              <option value="retryQueued">Corrección en cola</option>
              <option value="superseded">Reemplazado</option>
            </select>
          </label>
          <div id="pr-filter">
            <h3 class="filter-group-title">Pull request</h3>
            <label>Estado del PR
              <select id="state">
                <option value="">Todos</option><option value="open">Abierto</option>
                <option value="conflict">Con conflictos</option>
                <option value="actionable">Con acciones disponibles</option>
                <option value="integration">Integraciones del worker</option>
                <option value="draft">Borrador</option><option value="closed">Cerrado</option>
              </select>
            </label>
            <label>Elegibilidad
              <select id="eligibility">
                <option value="">Todas</option><option value="excluded">Revisión manual</option>
                <option value="waiting">En espera</option>
              </select>
            </label>
            <label>Revisión
              <select id="review">
                <option value="">Todas</option><option value="reviewed">Revisado</option>
                <option value="rejected">Rechazado</option><option value="pending">Sin revisión</option>
              </select>
            </label>
            <label>Rama base
              <select id="base"><option value="">Todas</option><option>develop</option><option>main</option></select>
            </label>
          </div>
          <div id="review-filters">
            <h3 class="filter-group-title">Revisión</h3>
            <label>Clasificación del PR
              <select id="level">
                <option value="">Todas</option><option value="simple">Simple</option><option value="standard">Estándar</option>
                <option value="complex">Complejo</option><option value="backend">Backend</option>
                <option value="unknown">Sin clasificar</option>
              </select>
            </label>
            <label>Revisor principal
              <select id="model">
                <option value="">Todos</option>${reviewHelp.options}<option value="unknown">Modelo sin registrar</option>
              </select>
            </label>
            <label>Veredicto
              <select id="verdict">
                <option value="">Todos</option><option value="ok">Revisión OK</option>
                <option value="blocked">Bloqueado</option><option value="pending">En revisión</option>
                <option value="failed">CI fallido</option><option value="fixing">En corrección</option>
                <option value="manual">Revisión manual</option>
                <option value="unknown">Sin veredicto</option>
              </select>
            </label>
          </div>
          </div>
          <div class="filter-sheet-footer">
            <button class="text-link" id="reset" type="button">Limpiar filtros</button>
            <button class="btn primary filter-sheet-apply" id="filters-apply" type="button">Aplicar</button>
          </div>
        </div>
      </details>
    </div>
  </div>
  <details id="batch-capacity" hidden>
    <summary>
      <span class="capacity-total flex">
        <span id="turn-meter" aria-hidden="true"></span>
        <strong id="turn-count"></strong>
        <span id="turn-free"></span>
      </span>
      <span id="turn-explanation"></span>
      <span class="capacity-toggle flex">Por proyecto ${icon("down")}</span>
    </summary>
    <div id="turns"></div>
  </details>
  <div class="flex" id="filter-bar" hidden><div class="filter-chips flex" id="filter-chips"></div><button class="text-link" id="clear" type="button">Limpiar filtros</button></div>
  <div id="merge-notice" role="status" hidden></div>
  <div id="list"></div>
  <footer class="pagination flex">
    <span id="count" aria-live="polite"></span>
    <div class="flex" id="list-paging">
      <button id="prev" aria-label="Anterior" class="btn">${icon("prev")}</button>
      <span id="page"></span>
      <button id="next" aria-label="Siguiente" class="btn">${icon("next")}</button>
    </div>
  </footer>
  <details id="map-waits" hidden>
    <summary class="flex">${icon("clock")}Esperas y turnos globales ${icon("down")}</summary>
    <div id="wait-summary" hidden></div>
  </details>
</section>`;

const releases = compact(`<section id="publication" class="card">
  <div class="toolbar flex">
    <div class="release-title flex">
      <h2 id="release-heading">Releases</h2>
      <div class="release-path flex">${icon("branch")}develop ${icon("arrow")} PR + CI ${icon("arrow")} ${icon("branch")}main</div>
    </div>
    <a class="text-link" id="all-releases" href="#releases">Ver historial ${icon("arrow")}</a>
  </div>
  <div class="release-grid">
    <div class="schedule">
      <div class="stars"></div>${rocket}
      <div class="flex">${icon("clock")}Próxima ventana</div>
      <strong id="next-release">—</strong>
      <span id="next-release-day">Buenos Aires</span>
      <small id="next-release-repo" hidden></small>
    </div>
    <div id="projects"></div>
  </div>
  <div id="history" hidden>
    <h3>Historial de releases</h3>
    <p>Las 12 solicitudes más recientes de cada proyecto.</p>
    <div id="deploys"></div>
  </div>
</section>`);

const close = `<button class="quiet dismiss" type="button" aria-label="Cerrar">${icon("close")}</button>`;
const help = compact(`<dialog id="help" aria-labelledby="guide">
  <div class="dialog-header help-header">
    <div class="help-header-row">
      <h2 id="guide" tabindex="-1">Cómo funciona Stitch</h2>
      ${close}
    </div>
    <div class="help-search-bar">
      <label class="help-search-field" for="help-search">
        ${icon("search")}
        <input type="search" id="help-search" placeholder="Buscar en la ayuda..." aria-label="Buscar en la ayuda" autocomplete="off">
      </label>
      <button class="search-clear" id="help-clear" type="button" aria-label="Limpiar búsqueda" title="Limpiar búsqueda" hidden>${icon("close")}</button>
    </div>
    <p id="help-status" class="help-status" role="status" aria-live="polite" hidden></p>
  </div>
  <div class="help-layout">
    <aside class="help-nav" aria-label="Temas de ayuda">
      <div class="help-tabs" role="tablist" aria-label="Temas de ayuda">
        <button type="button" class="help-tab" role="tab" id="help-tab-resumen" data-topic="resumen" aria-controls="help-panel-resumen" aria-selected="true">Resumen y configuración</button>
        <button type="button" class="help-tab" role="tab" id="help-tab-loops" data-topic="loops" aria-controls="help-panel-loops" aria-selected="false">Loops</button>
        <button type="button" class="help-tab" role="tab" id="help-tab-lotes" data-topic="lotes" aria-controls="help-panel-lotes" aria-selected="false">PRs e integración</button>
        <button type="button" class="help-tab" role="tab" id="help-tab-metricas" data-topic="metricas" aria-controls="help-panel-metricas" aria-selected="false">Métricas y conteos</button>
      </div>
    </aside>
    <div class="dialog-body help-body">
      <section class="help-panel" id="help-panel-resumen" role="tabpanel" aria-labelledby="help-tab-resumen" data-help-panel="resumen" data-help-label="Resumen y configuración">
        <header class="help-panel-head">
          <span class="help-topic-badge" aria-hidden="true">Resumen y configuración</span>
          <h3>Resumen y configuración</h3>
          <p class="help-lead">Seguí el estado de cada proyecto, ajustá revisores y verificá publicaciones.</p>
        </header>
        <div class="help-cards">
          <article class="help-card" data-help-item>
            <h4>Actividad por proyecto y panel</h4>
            <p>En <strong>Resumen</strong>, usá <strong>Mostrar detalle</strong> u <strong>Ocultar detalle</strong> para desplegar o plegar la lista de proyectos. El navegador recuerda tu elección. Elegí una fila para ver la actividad y los accesos del proyecto. Volvé a pulsarla para cerrar el detalle. Los contadores abren las colas de Stitch. En <strong>Configuración</strong> podés elegir el tema y abrir los ajustes. Buscá secciones, proyectos y PRs abiertos dentro de la selección con Ctrl o ⌘ + K. <strong>Merges en GitHub</strong> incluye todos los PRs fusionados en los proyectos seleccionados, también los de otras ramas, herramientas y forks. <strong>Actualizar panel</strong> renueva los datos del proyecto.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Configuración de revisores y límites</h4>
            <p>En <strong>Loops → Elegir repositorios</strong> buscá y marcá proyectos de Stitch. Para quitarlos, desmarcalos y confirmá. Conservás el historial. Las revisiones manuales y los reintentos respetan la configuración del proyecto. Un cambio de revisor se aplica a los pedidos nuevos. El panel, el worker y la PC comparten la selección. Si una app figura <strong>Sin verificar</strong>, revisá su workspace. Si está en <strong>Solo lectura</strong>, revisá la rama develop y los permisos de GitHub. Al volver a importar se conserva la pausa.</p>
            ${reviewHelp.settings}
          </article>
          <article class="help-card" data-help-item>
            <h4>Post-merge, revisión y publicaciones</h4>
            <p><strong>Post-merge</strong> muestra el resultado de los checks de la rama publicada y dónde corrieron («Sin ejecutar» indica que el job todavía no arrancó). En <strong>Revisión y CI</strong> consultás el trabajo en curso y en <strong>Última publicación</strong> consultás la release o el despliegue en Dokploy.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Cuentas y despliegue automático</h4>
            <p>GitHub y Loops usan la cuenta del worker. Para importar una app elegí el repositorio completo. El temporizador del panel publica cambios exclusivos de la UI tras verificar el merge a <code>develop</code>.</p>
            <p>Con el controlador opcional, el worker se actualiza al quedar libre. En <strong>Worker → Estado</strong>, <strong>Actualizar al finalizar</strong> frena lotes, Loops y Dependabot (CI pendiente sigue en <strong>Esperando a</strong>); <strong>Posponer 1 h</strong> sigue tomando trabajo. Si revierte o queda sin respuesta, prioriza <strong>Estado</strong> y avisa en <strong>Tareas</strong> (<strong>Ver estado</strong>).</p>
            <p>La PC puede seguir atendiendo al maintainer mientras el worker de proyectos está reservado. Al reanudarse, cada proyecto recupera la última publicación nocturna pendiente.</p>
          </article>
        </div>
        <div class="help-details-group">
          <details class="help-details" data-help-item>
            <summary><span>Detalles técnicos: recursos de PC, VM y respaldo de CI</span>${icon("next")}</summary>
            <p>En la PC, <code>python3 ~/.local/share/stitch-ci/timings.py --actions</code> muestra los tiempos por job y las pausas del monitor.</p>
            <div class="help-details-body">
              <p>Con el monitor activo, la PC espera un minuto seguido por debajo de 76 °C antes de iniciar cada VM. Ajusta la VM entre 2 y 6 GiB según la memoria libre, espera para iniciarla si hay menos de 4 GiB disponibles y pausa el trabajo a los 80 °C. En PRs y lotes de Loop con CI administrado, si solo fallan pruebas de Vitest por timeout durante una pausa térmica comprobada, Stitch puede repetir el CI una vez. Espera un minuto por debajo de 76 °C y exige que el nuevo intento pase. Si la PC descarta el reintento, Stitch procesa el fallo en el ciclo siguiente. Si falta información, espera hasta diez minutos desde el fallo.</p>
              <p>Loop agrupa PRs compatibles en la misma etapa según el límite (1 a 15). Si puede formar lote y aún no pasó revisión ni CI, espera hasta cinco minutos por otro PR. Conserva el plazo por PR, commit y base. Si falla la rutina de alcance, reintenta a los cinco minutos.</p>
              <p>El CI conjunto exige todo el lote aprobado sobre la misma base. Plazos de una hora desde la última espera confirmada de la PC y 24 horas en total.</p>
              <p>Si Stitch actualiza el PR individual con develop, reserva su turno hasta 15 minutos para la nueva revisión. El commit requiere aprobación y CI propios. Un rechazo de facturación verificado habilita el CI directo en la PC durante una hora para PRs de Loop, salvo en <strong>Solo GitHub</strong>.</p>
              <p>Si falta evidencia en una tarea fallida o sigue pendiente una prueba tras la aclaración, el worker puede pedir cambios a la tarea original después de 15 minutos. Comprueba la entrega del pedido anterior y registra cada envío por commit. Si la tarea terminó con la revisión en espera, puede recordar una vez una prueba pendiente. Si se retira una edición ajena en pruebas, verifica la reversión y exige cobertura de la tarea original. Un fallo al instalar dependencias impide integrar hasta que pasen las pruebas.</p>
              <p>Si un recordatorio anterior pasó por alto una regla de ESLint en la primera línea de una prueba, el worker compara las importaciones prohibidas con el commit rechazado. Una prohibición nueva en el archivo señalado permite otra revisión. La integración sigue requiriendo aprobación y CI.</p>
              <p>Un commit de revisión sin mensaje deja la sesión sin verificar. El worker vuelve a consultarla sin repetir el pedido. Si Stitch retoma una tarea tras el CI aprobado, conserva su turno individual hasta 15 minutos mientras responde. La confirmación de la PC debe seguir vigente para integrar.</p>
              <p>Si GitHub calculó el lote con una versión anterior de develop, el worker descarta el resultado. Puede actualizar la rama aprobada con develop si el proyecto cumple los requisitos. El nuevo commit requiere revisión y CI. Si la preparación falla antes de publicar, el proyecto cede el turno y el mismo commit espera cinco minutos. Un envío sin confirmar conserva la reserva. Cola en PC (≥5m) y STITCH_PC_BILLING.</p>
              ${reviewHelp.limit}
            </div>
          </details>
        </div>
      </section>

      <section class="help-panel" id="help-panel-loops" role="tabpanel" aria-labelledby="help-tab-loops" data-help-panel="loops" data-help-label="Loops" hidden>
        <header class="help-panel-head">
          <span class="help-topic-badge" aria-hidden="true">Loops</span>
          <h3>Loops</h3>
          <p class="help-lead">Consultá objetivos, revisá sugerencias y priorizá acciones manuales.</p>
        </header>
        <div class="help-cards">
          <article class="help-card" data-help-item>
            <h4>Estado de objetivos</h4>
            <p>Muestra cuántos loops están en estado óptimo y cuáles tienen tareas o avisos pendientes. Abrí el detalle de cada proyecto para revisar sugerencias, tareas activas y alertas.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Acciones manuales</h4>
            <p><strong>Actualizar loops</strong>, iniciar tareas, guardar límites, <strong>Reintentar consulta</strong> o cancelar pedidos en cola priorizan tu acción. <strong>Volver a verificar</strong> prioriza el commit actual. Si otro PR o lote tiene el turno, espera la próxima selección del proyecto.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Vistas compartibles</h4>
            <p>Los filtros activos se guardan en la dirección del navegador para recargar o compartir la misma vista sin perder el proyecto, la pestaña ni la búsqueda.</p>
          </article>
        </div>
        <div class="help-details-group">
          <details class="help-details" data-help-item>
            <summary><span>Detalles técnicos: reintentos y límites de API</span>${icon("next")}</summary>
            <div class="help-details-body">
              ${reviewHelp.sync}
              <p>Ante HTTP 429 de Stitch, el worker respeta <code>Retry-After</code> desde la respuesta (5 minutos por defecto, hasta 1 hora) y pausa sondeos, inicios, políticas y feedback; si se limita el descarte de una sugerencia, solo espera esa sugerencia y el plazo sobrevive a reinicios. Los rechazos permanentes 4xx de Loop quedan registrados sin reintentos automáticos; desde los avisos o el historial de descartes podés reintentar el descarte u ocultar el aviso.</p>
              <p>Al revisar una prueba, Loop distingue los mensajes de error que debe comprobar y las entradas nuevas aunque se repita el resultado esperado. El revisor comprueba que la prueba detecte el defecto y el CI sigue siendo obligatorio.</p>
              <p>Cuando se retira una edición ajena en pruebas, Loop comprueba la reversión y exige cobertura nueva de la tarea original. Si persiste un problema de regresión o de archivos protegidos sin un nuevo commit, el worker puede pedir una sola aclaración tras 15 minutos; tras 24 horas sin novedades en una tarea activa sin PR, puede pedir una actualización.</p>
            </div>
          </details>
          <details class="help-details" data-help-item>
            <summary><span>Detalles técnicos: parámetros de URL y persistencia</span>${icon("next")}</summary>
            <div class="help-details-body">
              <p>En <code>#loops</code>, los filtros activos (<code>repo</code>, <code>loop</code>, <code>tab</code>, <code>advice</code>, <code>history</code>, <code>q</code> y <code>page</code>) se reflejan en la URL. La selección automática inicial omite <code>tab</code>, los valores inválidos se limpian, las páginas fuera de rango se ajustan y un <code>loop</code> eliminado muestra aviso y se quita de la URL.</p>
              <p>Las políticas y el feedback solo se escriben en workspaces configurados o importados cuya rama base se confirma como <code>develop</code> antes de cada envío. Las aprobaciones de Loop persisten 15 minutos ante reinicios. Si GitHub omite datos de <code>develop</code>, el worker puede reconstruir parches desde versiones verificadas y renovar aprobaciones compatibles por proyecto.</p>
            </div>
          </details>
        </div>
      </section>

      <section class="help-panel" id="help-panel-lotes" role="tabpanel" aria-labelledby="help-tab-lotes" data-help-panel="lotes" data-help-label="PRs e integración" hidden>
        <header class="help-panel-head">
          <span class="help-topic-badge" aria-hidden="true">PRs e integración</span>
          <h3>PRs e integración</h3>
          <p class="help-lead">Seguí cada PR hasta develop y main. En Tareas, la cola se ordena por actividad reciente. Abrí cada PR para revisar sus acciones. Se agrupan los PRs del mismo lote y las esperas con un motivo común.</p>
        </header>
        <div class="help-cards">
          <article class="help-card" data-help-item>
            <h4>Actividad en vivo</h4>
            <p>Actividad cada 5 segundos y merges cada minuto. <strong>Proyectos</strong> recuerda si elegís Mostrar detalle u Ocultar detalle. Abrí uno para ver sus operaciones. <strong>Registro</strong> muestra consultas en curso y omite ciclos sin novedades. Al bajar aparece <strong>Pausado</strong>. Usá <strong>Ir al inicio</strong> para retomar las novedades. Sin conexión queda la última lectura.</p>
            ${reviewHelp.parallel}
          </article>
          <article class="help-card" data-help-item>
            <h4>Merges en GitHub</h4>
            <p>Hay una fila por PR fusionado, ordenada por la fecha del merge. Pulsá <kbd>/</kbd> para buscar por título, proyecto, autor, rama o número exacto como <code>#270</code>. Abrí la fila para ver el commit y las ramas. Los PRs cerrados sin merge quedan fuera de este historial.</p>
            <p>Para revisar pendientes, abrí <strong>Pull requests</strong>. Sus contadores y acciones se limitan a Stitch.</p>
            <p>La PC verifica que el PR siga seleccionado al tomar una revisión <strong>En cola</strong>. Si vence a los cinco minutos, Loop prioriza la renovación una vez por commit y base.</p>
            <p>Abrí el intento de integración para ver el motivo del bloqueo, los PRs afectados o el check fallido, si está disponible. <strong>CI en la PC</strong> espera las pruebas de ese commit.</p>
          </article>
        </div>
        <ol class="steps">
          <li data-help-item>${icon("layers")}<strong>Selección de PRs</strong>
            <p>Los PRs de ramas <code>stitch/</code> del mismo proyecto deben apuntar a <code>develop</code>; si alguno llega a <code>main</code>, el orquestador corrige la base cada cinco minutos. <span id="batch-rule"></span> Omite borradores.</p>
            ${reviewHelp.history}
            <a class="text-link" href="#procesamiento" id="technical-history">Ver diagnóstico de integraciones ${icon("arrow")}</a>
          </li>
          <li data-help-item>${icon("workflow")}<strong>Revisión e integración</strong>
            ${reviewHelp.individual}
          </li>
          <li data-help-item>${icon("check")}<strong>CI y merge en develop</strong>
            ${reviewHelp.integration}
          </li>
          <li data-help-item>${icon("rocket")}<strong>Release a main</strong>
            <p>Según el horario de cada proyecto en Buenos Aires, o por pedido manual, se buscan cambios en <code>develop</code>. La release tiene su propio PR, checks y verificación de producción.</p>
          </li>
        </ol>
        <div class="help-cards">
          <article class="help-card" data-help-item>
            <h4>Clasificación, veredicto y turnos</h4>
            ${reviewHelp.classification}
          </article>
          <article class="help-card" data-help-item>
            <h4>Conflictos y acciones manuales</h4>
            ${reviewHelp.conflicts}
          </article>
          <article class="help-card" data-help-item>
            <h4>Errores de carga y reintentos</h4>
            <p>Si falla una consulta de lista cuando ya había filas cargadas, el panel conserva esas filas y vuelve los filtros, el proyecto, los botones y la URL al último alcance cargado. En ese aviso, <strong>Reintentar</strong> vuelve a aplicar y consultar el cambio que falló, mientras que <strong>Actualizar panel</strong> refresca el alcance visible. En el detalle de un lote o PR, si falla la carga en vivo, un aviso indica qué datos faltan sobre el resumen guardado y ofrece <strong>Reintentar</strong>.</p>
          </article>
        </div>
        <div class="help-glossary" data-help-item>
          <h4>Estados del PR en la cola</h4>
          <dl class="guide">
            <dt>Elegible</dt><dd>Cumple las condiciones para la integración automática. Puede esperar un turno, otro PR compatible o el plazo individual.</dd>
            <dt>En curso</dt><dd>El PR está en revisión, CI, merge o cierre. El CI de respaldo en la PC puede continuar mientras otros proyectos usan los turnos disponibles.</dd>
            <dt>Bloqueado</dt><dd>Hay una condición pendiente. El motivo indica qué debe cambiar o qué volverá a comprobar el worker.</dd>
            <dt>Manual</dt><dd>Requiere intervención para integrar. Incluye cambios de archivos protegidos, los que necesitan inspección y los PRs del propio orquestador fuera del flujo automático.</dd>
            <dt>Cerrado</dt><dd>Se cerró sin integrar y ya no participa en la cola.</dd>
          </dl>
        </div>
        <div class="help-details-group">
          <details class="help-details" data-help-item>
            <summary><span>Detalles técnicos: CI, reintentos y respaldo en PC</span>${icon("next")}</summary>
            <div class="help-details-body">
              <p>En un lote de un solo PR con el workflow <code>stitch-ci</code> habilitado, el worker usa el PR original y agrega un commit solo si hay ajustes; los demás lotes usan un PR de integración y luego cierran los originales revisados.</p>
              <p>Si GitHub interrumpe la ejecución sin fallos en los jobs, el worker puede volver a pedir CI una vez para el mismo PR aprobado con <code>stitch-ci</code> conservando la revisión. Si vuelve a interrumpirse, revisá Actions y usá <strong>Reintentar CI</strong> en el detalle del lote.</p>
              <p>La espera del CI de respaldo puede durar hasta 2 horas sin contar pausas. Una oferta sin recoger no cuenta como trabajo en curso. En proyectos privados compatibles buscá <strong>Stitch post-merge</strong> en el commit; en PRs de Loops con <strong>Stitch verify</strong>, la PC comprueba ambos jobs y exige confirmar la tarea antes del merge. Tras corregir un defecto de Loop, el PR necesita un control de regresión nuevo o reforzado validado en la revisión.</p>
              <p>En proyectos con respaldo nocturno en la PC, un fallo de un job obligatorio marca la release como <strong>Falló</strong> sin frenar <code>develop</code>; si GitHub confirma una desconexión del runner, Stitch puede repetir una vez los cuatro jobs juntos dentro del plazo.</p>
            </div>
          </details>
        </div>
      </section>

      <section class="help-panel" id="help-panel-metricas" role="tabpanel" aria-labelledby="help-tab-metricas" data-help-panel="metricas" data-help-label="Métricas y conteos" hidden>
        <header class="help-panel-head">
          <span class="help-topic-badge" aria-hidden="true">Métricas y conteos</span>
          <h3>Métricas y conteos</h3>
          <p class="help-lead">Entendé qué pull requests entran en cada contador y cómo se agrupan las curvas.</p>
        </header>
        <div class="help-cards">
          <article class="help-card" data-help-item>
            <h4>Qué PRs se cuentan</h4>
            <p>Las cuatro tarjetas incluyen todos los PRs de ramas <code>stitch/</code> del mismo repositorio desde el primero registrado, incluso hacia <code>main</code> o sin tarea de Loop. Elegí un proyecto para ver sus totales. Las integraciones del worker son de solo lectura y se cuentan aparte en <strong>Integraciones abiertas</strong>. Consultalas en <strong>Estado del PR → Integraciones del worker</strong>.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Integrados, sin integrar y curvas</h4>
            <p>En <strong>Pull requests → Integrados</strong> aparecen los PRs de Stitch fusionados en GitHub o integrados junto con otros PRs para el mismo SHA. Para consultar todos los merges, abrí <strong>Resumen → Merges en GitHub</strong>. El resto queda en <strong>Sin integrar</strong>. Tocá una tarjeta para filtrar y volvé a tocarla para quitar el filtro. Un PR puede figurar en varias categorías.</p>
            <p>Las curvas agrupan los PRs de cada categoría por su última actualización en Buenos Aires, desde la más antigua disponible hasta hoy. Si el historial supera los 28 días, cada punto agrupa varios días. Los PRs sin fecha solo cuentan en el total.</p>
          </article>
        </div>
        <div class="help-glossary" data-help-item>
          <h4>Categorías de métricas</h4>
          <dl class="guide">
            <dt>Abiertos</dt><dd>PRs de origen abiertos en GitHub y sin integrar, incluidos los borradores; excluye los PRs de integración del worker.</dd>
            <dt>Revisados</dt><dd>Con revisión en GitHub o resultado de lote validado.</dd>
            <dt>Modificados</dt><dd>Con varios commits o un cambio de SHA observado.</dd>
            <dt>Rechazados</dt><dd>Con etiqueta de rechazo o cambios solicitados vigentes.</dd>
          </dl>
        </div>
      </section>

      <div id="help-empty" class="help-empty" hidden>
        <p>No encontramos coincidencias para tu búsqueda.</p>
        <button type="button" class="text-link" id="help-empty-clear">Limpiar búsqueda</button>
      </div>
    </div>
  </div>
</dialog>`);

export function dashboardPage(
  data: DashboardSnapshot,
  nonce: string,
  preview = false,
  assets: { css: string; js: string } = {
    css: dashboardAssets.dashboardCss.path,
    js: dashboardAssets.dashboardJs.path,
  },
) {
  // Older workers omit the tenant fields until their first coordinated rollout.
  const owner = data.githubOwner ?? "franprince";
  if (typeof owner !== "string" || !/^[a-zA-Z0-9-]{1,39}$/.test(owner))
    throw Error("Invalid dashboard owner");
  const csrf = '<input type="hidden" name="csrf" value="' + data.csrf + '">';
  return frame(
    "Panel",
    `<div id="dashboard-shell">
${navigation}
<dialog id="navigation-drawer" aria-label="Navegación"></dialog>
<div class="dashboard-main">
${compact(`<header class="top">
  <div class="wrap flex">
    <button class="quiet" id="menu-button" aria-label="Mostrar navegación" aria-controls="sidebar">${icon("panel")}${icon("menu")}</button>
    <label class="picker btn">${icon("layers")}<span id="repo-label">Todos los proyectos</span>${icon("down")}
        <select id="repo" aria-label="Proyecto"><option value="">Todos los proyectos</option></select>
      </label>

    <div class="account flex">
      <button class="flex" id="quick-search" aria-keyshortcuts="Control+k Meta+k" aria-label="Buscar en el panel" aria-haspopup="dialog">${icon("search")}<span>Buscar…</span><kbd>Ctrl K</kbd></button>
      <button class="quiet" id="theme" aria-label="Cambiar tema"></button>
      <button class="quiet" data-log aria-haspopup="dialog" aria-label="Actividad reciente" title="Actividad reciente">${icon("bell")}</button>
      <button class="quiet" data-help data-help-topic="auto" aria-haspopup="dialog" title="Cómo funciona Stitch" aria-label="Ayuda">${icon("help")}</button>
      <details class="menu" id="account">
        <summary class="flex" aria-label="Cuenta">${avatar}${icon("down")}</summary>
        <div class="popover">
          <strong>${owner}</strong>
          <a href="#configuracion">${icon("gear")}Configuración</a>
          <button id="account-theme" type="button"></button>
          <button type="button" id="account-service" aria-haspopup="dialog">${icon("pulse")}Estado del servicio</button>
          <a href="/">${icon("pulse")}<span>Salud pública</span>${icon("external")}</a>
          <form action="/dashboard/logout" method="post">${csrf}<button>${icon("logout")}Salir</button></form>
        </div>
      </details>
    </div>
  </div>
</header>`)}
<main class="wrap">
${compact(`  <div id="notice-live" class="sr-only">
    <div id="notice-status" role="status" aria-live="polite" aria-atomic="true"></div>
    <div id="notice-alert" role="alert" aria-live="assertive" aria-atomic="true"></div>
  </div>
  <div id="notice" class="flex" hidden><span></span>${close}</div>
  <section class="hero" id="hero">
    <canvas id="sky" aria-hidden="true"></canvas>
    <div class="intro">
      <h1 id="title">Resumen</h1>
      <p id="view-description"></p>
      <div class="flex hero-status"><button class="flex" id="hero-worker" aria-haspopup="dialog"></button>
      <button class="flex" id="refresh" aria-label="Actualizar panel" aria-describedby="stamp" title="Actualizar datos del panel">${icon("refresh")}<span id="stamp"></span></button>
      <span id="metric-period" hidden></span></div>
    </div>
    <div class="actions flex">
      <div class="flex" id="view-actions"></div>
      <button type="button" id="loop-import" class="btn primary" aria-haspopup="dialog" hidden>${icon("plus")}Elegir repositorios</button>
      <button class="btn primary" id="new" aria-haspopup="dialog" hidden>${icon("plus")}Crear release</button>
      <button class="btn" id="loop-settings" aria-haspopup="dialog" hidden>${icon("filters")}Ajustes del proyecto</button>
    </div>
  </section>
  <section id="metrics" aria-label="Filtrar pull requests" aria-describedby="metric-period" hidden></section>
  <div id="live-compact" class="flex" hidden>
    <a href="#resumen" class="flex"><span class="dot"></span>Actividad en vivo</a>
    <span id="live-brief"></span>
    <button type="button" class="text-link" data-log aria-haspopup="dialog">${icon("clock")}Registro</button>
  </div>
  <section id="overview" aria-labelledby="overview-title" hidden>
    <div class="card" id="overview-metrics"></div>
    <div id="dashboard-grid">
      <div class="dash-stack">
        <section class="card" id="queue-preview" aria-label="Cola de trabajo"></section>
    <div id="live-work" class="card" data-collapsed="false">
      <div class="board-head flex">
        <h2 id="overview-title" class="flex"><span class="dot"></span>Proyectos</h2>
        <button type="button" class="quiet" data-help data-help-topic="resumen" aria-label="Cómo leer la actividad por proyecto" aria-haspopup="dialog">${icon("info")}</button>
        <span id="live-status">Conectando…</span>
        <button id="global-limits" type="button" aria-haspopup="dialog"></button>
        <div class="board-head-actions flex">
          <a class="text-link" href="/dashboard/ci">Logs de CI ${icon("arrow")}</a>
          <button type="button" class="text-link" data-log aria-haspopup="dialog">${icon("clock")}Registro<span id="worker-operations" hidden></span></button>
          <button type="button" id="live-toggle" class="text-link" aria-expanded="true" aria-controls="live-body"><span id="live-toggle-label">Ocultar detalle</span>${icon("down")}</button>
        </div>
      </div>
      <p id="live-summary" hidden>Conectando…</p>
      <div id="live-body">
        <div id="project-board"></div>
      </div>
    </div>
      </div>
      <div class="dash-stack">
        <section class="card" id="recent-activity">
          <div class="panel-title flex"><h2>Actividad reciente</h2>${icon("pulse")}</div>
          <div id="recent-items"><p class="quick-hint">Consultando actividad…</p></div>
          <button type="button" class="text-link" data-log aria-haspopup="dialog">Ver toda la actividad ${icon("arrow")}</button>
        </section>
        <section class="card" id="merge-chart"></section>
      </div>
    </div>
    <section class="flex" id="summary" aria-label="Pull requests de Stitch" hidden>
      <button id="open-pr" class="text-link" title="Ver PRs abiertos de Stitch"></button>
      <div id="pr-overview"></div>
      <button id="actionable-pr" class="text-link" title="Ver PRs que podés desbloquear"></button>
      <button id="integration-pr" class="text-link" hidden></button>
    </section>
  </section>`)}
  <section id="settings-view" hidden></section>
  <section id="loop-cards" aria-label="Proyectos de Loops" hidden></section>
  ${loops}
  <section id="tasks-view" aria-label="Tareas" hidden></section>
  ${flow}
${compact(`  <div id="overview-schedule" class="flex" hidden>
    ${icon("rocket")}<span>Próxima ventana</span>
    <strong id="overview-next-release"></strong>
    <a class="text-link" id="overview-releases-link" href="#releases">Ver releases ${icon("arrow")}</a>
  </div>`)}
  ${releases}
  <footer class="bottom flex">
    <span>Stitch Orchestrator ${preview ? '<span class="demo">Demo</span>' : ""}</span>
    <button class="text-link" data-help data-help-topic="auto" aria-haspopup="dialog">Cómo funciona ${icon("help")}</button>
  </footer>
</main></div></div>
${help}
<dialog id="detail" aria-labelledby="detail-title">
  <div class="dialog-header">
    <h2 id="detail-title" tabindex="-1"></h2>
    ${close}
  </div>
  <div id="detail-content"></div>
</dialog>
${compact(`<dialog id="modal" aria-labelledby="create-title">
  <div class="dialog-header">
    <h2 id="create-title" tabindex="-1">Crear release manual</h2>
    ${close}
  </div>
  <form class="dialog-form" method="post" action="/dashboard/release">${csrf}
    <div class="dialog-body">
      <p>Si hay cambios, Stitch creará una rama desde develop. Si el CI pasa y se cumplen los controles, hará merge en main y verificará producción.</p>
      <label>Proyecto<select id="target" name="repo" required></select></label>
      <input type="hidden" name="confirm" id="confirmRepo">
      <div class="route flex">${icon("branch")}develop ${icon("arrow")} ${icon("branch")}main</div>
      <p id="warning" role="status"></p>
      ${preview ? '<p class="demo">Simulación local. No se publicará nada.</p>' : ""}
    </div>
    <div class="modal-footer">
      <div id="release-feedback" class="modal-feedback"><div class="modal-status flex" role="status" aria-live="polite"></div><div class="modal-alert orange" role="alert"></div></div>
      <div class="dialog-actions flex">
        <button class="btn" id="cancel" type="button">Cancelar</button>
        <button class="btn primary" id="submit">${icon("rocket")}Encolar release</button>
      </div>
    </div>
  </form>
</dialog>`)}
<script id="dashboard-data" type="application/json">${JSON.stringify(data).replaceAll("<", "\\u003c")}</script>
<script src="${assets.js}" nonce="${nonce}" defer></script>`,
    assets.css,
  );
}
