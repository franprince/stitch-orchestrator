import { antenna, avatar, rocket } from "./ui/art";
import { brand, dashboardAssets, frame, gatePage } from "./ui/frame";
import { icon, symbols } from "./ui/icons";
import type { DashboardSnapshot } from "./ui/snapshot";

export function loginPage(error: boolean, stylesheet = dashboardAssets.commonCss.path) {
  return gatePage(
    "Acceso",
    `<h1>Panel privado</h1>
    <p>Usá tu cuenta autorizada para ver los lotes de Stitch y gestionar releases.</p>
    ${error ? '<p role="alert">No se pudo verificar el acceso. Volvé a iniciar sesión con la cuenta autorizada.</p>' : ""}
    <a class="btn primary" href="/dashboard/login">Ingresar con GitHub →</a>`,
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

const navigation = `<nav aria-label="Panel">
  <a href="#resumen">${icon("dashboard")}Resumen</a>
  <a href="#loops">${icon("loops")}Loops</a>
  <a href="#prs">${icon("pull")}Pull requests</a>
  <a href="#releases">${icon("rocket")}Releases</a>
</nav>`;

const loops = `<section id="loop-panel" aria-label="Stitch Loop" hidden>
  <aside class="card">
    <div class="loop-overview">
      <h2>Loops por proyecto</h2>
      <p id="loop-capacity"></p>
      <p id="loop-metric"></p>
      <button type="button" id="loop-import" class="btn" aria-haspopup="dialog" hidden>${icon("dashboard")}Gestionar apps</button>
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
    <div class="flex">
      <h2 id="heading" tabindex="-1">Mapa de lotes</h2>
      <button class="quiet" data-help data-help-topic="lotes" aria-haspopup="dialog" aria-label="Cómo funciona el orquestador" title="Cómo funciona el orquestador">${icon("info")}</button>
      <button class="dependabot-chip" id="dependabot-active" type="button" aria-haspopup="dialog" hidden><span class="dot" aria-hidden="true"></span><span>Dependabot activo</span></button>
    </div>
    <div class="switch flex" id="modes" role="group" aria-label="Vista de lotes">
      <button id="map-current" title="Hasta cuatro proyectos con trabajo en curso">Actuales</button>
      <button id="groups">Historial</button>
      <button id="loose">Sin lote <span id="loose-count"></span></button>
    </div>
    <div class="switch flex" id="pr-lists" role="group" aria-label="Listas de pull requests" hidden>
      <button id="unmerged">Sin integrar <span id="unmerged-count"></span></button>
      <button id="integrated">Integrados <span id="integrated-count"></span></button>
    </div>
    <button class="btn" id="unblock" aria-haspopup="dialog" title="Conflictos, bloqueos y revisiones manuales que podés gestionar en todas las páginas" hidden>${icon("layers")}Desbloquear en lote <span></span></button>
    <div class="flex tools">
      <div class="search flex">
        <label class="search-field flex" for="search">${icon("search")}
          <input type="search" id="search" placeholder="Buscar PR o lote" aria-label="Buscar PR, lote, proyecto o motivo" aria-keyshortcuts="/" autocomplete="off">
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
            <label id="batch-filter">Estado del lote
            <select id="stage">
              <option value="">Todos</option><option value="active">Con turno activo</option>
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
                <option value="actionable">Con acciones de lote</option>
                <option value="integration">Integraciones del worker</option>
                <option value="draft">Borrador</option><option value="closed">Cerrado</option>
              </select>
            </label>
            <label>Elegibilidad
              <select id="eligibility">
                <option value="">Todas</option><option value="excluded">Revisión manual</option>
                <option value="waiting">Esperando lote</option>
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
                <option value="">Todos</option><option value="sonnet">Sonnet</option>
                <option value="codex">Codex</option><option value="astra">Astra</option><option value="haiku">Haiku</option>
                <option value="opus">Opus</option><option value="claude">Claude (Loop)</option><option value="unknown">Modelo sin registrar</option>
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
  <div id="wait-summary" hidden></div>
  <section id="processing" aria-labelledby="processing-title" hidden>
    <div class="processing-overview">
      <strong id="processing-title">PRs sin integrar</strong>
      <span id="processing-capacity"></span>
    </div>
    <div id="processing-options" role="group" aria-label="Filtrar PRs por procesamiento"></div>
  </section>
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
  <div id="list"></div>
  <footer class="pagination flex">
    <span id="count" aria-live="polite"></span>
    <div class="flex" id="list-paging">
      <button id="prev" aria-label="Anterior" class="btn">${icon("prev")}</button>
      <span id="page"></span>
      <button id="next" aria-label="Siguiente" class="btn">${icon("next")}</button>
    </div>
  </footer>
</section>`;

const releases = `<section id="publication" class="card">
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
</section>`;

const close = `<button class="quiet dismiss" type="button" aria-label="Cerrar">${icon("close")}</button>`;
const help = `<dialog id="help" aria-labelledby="guide">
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
        <button type="button" class="help-tab" role="tab" id="help-tab-lotes" data-topic="lotes" aria-controls="help-panel-lotes" aria-selected="false">Lotes y PRs</button>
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
            <p>Elegí un proyecto en <strong>Resumen</strong> para ver sus PRs abiertos o tocá un contador para ir a esa cola. <strong>con acciones de lote</strong> reúne PRs de varias colas que admiten acción. <strong>Actualizar panel</strong> renueva el alcance visible; recargá la pestaña para ver cambios visuales de la interfaz.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Configuración de revisores y límites</h4>
            <p>Desde <strong>Resumen → Configurar</strong> o <strong>Configuración → Proyectos</strong> elegís quién selecciona y revisa tareas y PRs, o aplicás cambios a varios proyectos con <strong>Todos los proyectos de Loops</strong>. <strong>Global</strong> abre los límites compartidos; <strong>Todo con Codex</strong> espera a la PC sin usar Claude y <strong>Todo con Claude</strong> vuelve al esquema anterior. <strong>Solo GitHub</strong> desactiva nuevos respaldos de CI en la PC. En Bookmark Save, <strong>Siempre PC</strong> envía los nuevos checks de PRs y lotes de Stitch a la PC desde el primer intento. Volvé a <strong>Automático</strong> para usar GitHub con respaldo por facturación. En <strong>Estado del servicio → Respaldo en PC y lotes</strong> ves la ventana activa de facturación, la cola en la PC y el estado de lotes o respaldo individual de Bookmark Save.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Post-merge, revisión y publicaciones</h4>
            <p><strong>Post-merge</strong> muestra el resultado de los checks de la rama publicada y dónde corrieron («Sin ejecutar» indica que el job todavía no arrancó). En <strong>Revisión y CI</strong> abrís el lote en curso y en <strong>Última publicación</strong> consultás la release o el despliegue en Dokploy.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Cuentas y despliegue automático</h4>
            <p>Los enlaces de GitHub y Loops usan la cuenta configurada en el worker; para importar una app elegí un repositorio completo. Con el despliegue automático activo, los cambios exclusivos del panel se publican al verificar el merge a <code>develop</code> sin interrumpir lotes en curso.</p>
          </article>
        </div>
        <div class="help-details-group">
          <details class="help-details" data-help-item>
            <summary><span>Detalles técnicos: recursos de PC, VM y respaldo de CI</span>${icon("next")}</summary>
            <p>En la PC, <code>python3 ~/.local/share/stitch-ci/timings.py --actions</code> muestra los tiempos por job y las pausas del monitor.</p>
            <div class="help-details-body">
              <p>Con el monitor activo, la PC espera un minuto seguido por debajo de 76 °C antes de iniciar cada VM. Ajusta la VM entre 2 y 6 GiB según la memoria libre, espera para iniciarla si hay menos de 4 GiB disponibles y pausa el trabajo a los 80 °C. En PRs y lotes de Loop con CI administrado, si solo fallan pruebas de Vitest por timeout durante una pausa térmica comprobada, Stitch puede repetir el CI una vez. Espera un minuto por debajo de 76 °C y exige que el nuevo intento pase.</p>
              <p>En los proyectos con integración agrupada, como Bookmark Save, Loop también prioriza las revisiones que Codex ya terminó en la PC. Si pasan cinco minutos sin otro PR compatible, Loop puede elegir el PR individual. Si otra tarea interrumpe la espera, conserva el tiempo para el mismo PR, commit y base. Vuelve a verificar la aprobación y elige el lote o el PR listo antes de iniciar otra corrección. Mientras se valida el lote, solo se comprueban sus integrantes. Los demás PRs y correcciones esperan. Antes de integrar vuelve a comprobar la tarea, el commit, la base y el CI. El worker puede agrupar hasta cuatro PRs compatibles por lote (con 1 hora desde la última espera confirmada de la PC y 24 horas máximo). Cuando Stitch actualiza con develop el PR que tiene el turno individual, lo reserva hasta 15 minutos para una nueva revisión. Una vez aprobado, conserva el turno para CI antes de iniciar otra tarea. El commit nuevo requiere aprobación y CI propios. Un rechazo de facturación verificado habilita el CI directo en la PC durante 1 hora para PRs de Loop, salvo que esté activo <strong>Solo GitHub</strong>.</p>
              <p>Cuando se retira una edición ajena en una prueba, Loop verifica el cambio y sigue pidiendo cobertura funcional de la tarea original.</p>
              <p>Si un PR de un proyecto con integración agrupada supera las 2500 líneas, falta evidencia en una tarea fallida o sigue pendiente una prueba después de la aclaración, el worker puede pedir cambios en la tarea original tras 15 minutos. Si la tarea terminó y la revisión quedó en espera, puede recordar una vez la prueba pedida en un commit anterior tras comprobar que todavía falta. Al retomar una espera guardada verifica también la entrega del pedido original. Registra el envío por commit. Un fallo al instalar dependencias también impide integrar el PR hasta que pasen las pruebas.</p>
              <p>Si un recordatorio anterior pasó por alto una regla de ESLint en la primera línea de una prueba, el worker compara las importaciones prohibidas con el commit rechazado. Una prohibición nueva en el archivo señalado permite otra revisión. La integración sigue requiriendo aprobación y CI.</p>
              <p>Un commit de revisión sin mensaje deja la sesión sin verificar. El worker vuelve a consultarla sin repetir el pedido y da turno a otros PRs. Si Stitch retoma una tarea tras el CI aprobado, conserva su turno individual hasta 15 minutos mientras responde. La confirmación de la PC debe seguir vigente para integrar.</p>
              <p>Si GitHub calculó el lote con una versión anterior de develop, el worker descarta ese resultado. Cuando termina el turno individual, puede actualizar las ramas aprobadas que cumplan los requisitos y pedir una revisión nueva antes del CI del lote.</p>
              <p><strong>Estado del servicio → Respaldo en PC y lotes</strong> muestra <strong>Ruta por facturación</strong> (consulta de solo lectura con caché ETag sobre <code>STITCH_PC_BILLING</code> durante los ciclos programados de sincronización cuando <code>bookmark-save</code> está activo, sin pausa, en modo <code>Automático · GitHub con respaldo en la PC</code> y fuera de límite REST), <strong>Cola en PC</strong> (pedidos activos en <code>loop_pc</code> y antigüedad desde la primera observación, con aviso naranja a partir de 5 minutos para revisar temperatura o memoria en la PC; el equipo no reporta temperatura ni memoria al panel), <strong>Lote de bookmark-save</strong> y <strong>Respaldo individual</strong> (ventana de 45 min, reserva de 15 min de revisión pendiente o cola). Mientras el diálogo está abierto, los contadores de espera, vencimiento y ventanas se actualizan automáticamente en vivo; en <strong>Configuración → Proyectos → CI de pull requests</strong>, el aviso de ruta directa se oculta al vencer.</p>
              <p>El tope de Claude cuenta los envíos de rutinas de Loops y opiniones de Dependabot en 5 horas (vacío conserva límites horarios; cero frena nuevos envíos). En <strong>Configuración</strong>, los enteros no negativos normalizan ceros a la izquierda; si otra pestaña guardó cambios, el formulario pide <strong>Actualizar panel</strong> antes de volver a guardar.</p>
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
            <p>Usá <strong>Actualizar loops</strong>, iniciar tareas, guardar límites, <strong>Reintentar consulta</strong> o cancelar pedidos en cola para priorizar tu acción. En un PR de Loops, <strong>Volver a verificar</strong> prioriza el commit actual en el próximo ciclo.</p>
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
              <p><strong>Actualizar loops</strong> y las acciones manuales en Loops (iniciar tareas, guardar límites, <strong>Reintentar consulta</strong> o cancelar pedidos en cola) interrumpen las consultas automáticas a APIs de modelos en curso para responder antes. La consulta interrumpida puede volver a intentarse en un ciclo posterior, pero sigue contando en el cupo de <strong>Consultas por API en 24 h</strong>; un disparo de rutina de Claude ya enviado se deja terminar para conservar su sesión y evitar duplicados.</p>
              <p>Ante HTTP 429 de Stitch, el worker respeta <code>Retry-After</code> desde la respuesta (5 minutos por defecto, hasta 1 hora) y pausa sondeos, inicios, políticas y feedback; si se limita el descarte de una sugerencia, solo espera esa sugerencia y el plazo sobrevive a reinicios. Los rechazos permanentes 4xx de Loop quedan registrados sin reintentos automáticos.</p>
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

      <section class="help-panel" id="help-panel-lotes" role="tabpanel" aria-labelledby="help-tab-lotes" data-help-panel="lotes" data-help-label="Lotes y PRs" hidden>
        <header class="help-panel-head">
          <span class="help-topic-badge" aria-hidden="true">Lotes y PRs</span>
          <h3>Lotes y PRs</h3>
          <p class="help-lead">Seguí el recorrido de cada PR desde la cola hasta develop y la release a main.</p>
        </header>
        <div class="help-cards">
          <article class="help-card" data-help-item>
            <h4>Actividad en vivo</h4>
            <p><strong>En curso</strong> muestra tareas y operaciones del worker. <strong>En espera</strong> reúne colas, pausas y PRs que requieren atención. <strong>Lotes</strong> incluye todos los proyectos de Resumen. El contador suma los turnos en uso. Si hay lugar, Codex puede ocupar otro turno para revisar un PR independiente mientras Stitch trabaja en el mismo proyecto. Las reservas todavía sin confirmar se muestran por separado. Un PR elegible todavía puede necesitar la aprobación de Loop. Si una recuperación individual puede esperar sin reservar el proyecto, el worker busca otra con aprobación vigente y después evalúa PRs nuevos. <strong>Registro</strong> conserva los últimos 100 eventos desde el reinicio del worker. Usá Ampliar para leer listas largas. La actividad se consulta cada 5 segundos. Los datos del mapa se actualizan cada minuto. Si falla la conexión, se conserva la última lectura.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Mapa de lotes y búsqueda</h4>
            <p><strong>Actuales</strong> muestra una fila por proyecto en ejecución. Incluye tareas sin PR, revisiones, integraciones, CI y publicaciones. Los seis proyectos iniciales y cada nueva importación comparten los mismos turnos, cuatro por defecto. La PC prioriza proyectos libres. Cada proyecto admite una sola integración a la vez. Si un PR espera otro commit, Loop puede iniciar una tarea independiente del mismo proyecto. Al liberarse un turno, el worker vuelve a evaluar la cola. <strong>Historial</strong> incluye los demás lotes. La búsqueda y los filtros de lote consultan todo el historial.</p>
            <p>Una revisión aparece <strong>En cola</strong> durante cinco minutos como máximo por solicitud. Si la PC no la toma, Loop indica el vencimiento y vuelve a verificar el PR antes de enviarlo. Una revisión recibida se vuelve a comprobar antes de aplicar cambios.</p>
            <p>Si ves <strong>CI fallido</strong>, abrí el lote para consultar el check que falló y su enlace cuando estén disponibles. <strong>Bloqueado</strong> indica un problema en la revisión. El detalle identifica los PRs afectados o aclara si solo se recibió el veredicto. <strong>CI en la PC</strong> indica que el orquestador espera el resultado de las pruebas para ese commit.</p>
            <p>Los lotes de <strong>Loop</strong> incluyen los PRs que el orquestador procesa individualmente y los que agrupa. Filtrá por proyecto o buscá el número de PR. El detalle muestra la espera, los checks y el commit en <code>develop</code> cuando se confirma la integración. Es de solo lectura.</p>
            <p>El mapa muestra cada PR en su último lote e identifica si revisó Codex, Claude, OpenAI o un lote <strong>Mixto</strong>. Abrí una fila para ver el detalle completo, buscá por motivo o usá <code>#270</code> para un número exacto de PR, y filtrá por <strong>Reemplazado</strong> para consultar intentos anteriores.</p>
          </article>
        </div>
        <ol class="steps">
          <li data-help-item>${icon("layers")}<strong>Selección de PRs</strong>
            <p>Los PRs de ramas <code>stitch/</code> del mismo proyecto deben apuntar a <code>develop</code>; si alguno llega a <code>main</code>, el orquestador corrige la base cada cinco minutos. <span id="batch-rule"></span> Omite borradores y cambios fuera de los límites permitidos.</p>
          </li>
          <li data-help-item>${icon("workflow")}<strong>Revisión e integración</strong>
            <p>Si el proyecto usa revisión individual, cada PR necesita aprobación antes de integrarse. La rutina de Claude prepara el commit con Sonnet para cambios habituales y Opus para backend, casos complejos y reintentos.</p>
          </li>
          <li data-help-item>${icon("check")}<strong>CI y merge en develop</strong>
            <p>Con los checks en verde y sin cambios solicitados, se hace squash del commit verificado en <code>develop</code>. Ante fallos de pruebas o conflictos, el worker puede reintentar con Opus o separar los PRs aptos; si vuelve a fallar, requiere un nuevo commit o inspección manual.</p>
          </li>
          <li data-help-item>${icon("rocket")}<strong>Release a main</strong>
            <p>Según el horario de cada proyecto en Buenos Aires, o por pedido manual, se buscan cambios en <code>develop</code>. La release tiene su propio PR, checks y verificación de producción.</p>
          </li>
        </ol>
        <div class="help-cards">
          <article class="help-card" data-help-item>
            <h4>Clasificación, veredicto y turnos</h4>
            <p>Cada PR se clasifica por separado (el borde punteado indica evaluación preliminar). Desde el indicador de estado del worker en la barra superior o en <strong>Cuenta → Estado del servicio → Selector de modelos</strong> podés elegir los revisores por proyecto; por defecto, Haiku revisa cambios simples, Codex los demás y Opus valida posibles bloqueos. Los turnos de <strong>Resumen</strong> son globales; en <strong>Sin lote</strong> y <strong>Pull requests</strong>, los contadores filtran la lista en el lugar.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Conflictos y acciones manuales</h4>
            <p>En un PR con conflictos, usá <strong>Resolver conflictos</strong> para revisar una propuesta antes de <strong>Aplicar al PR</strong>. También podés usar <strong>Nueva revisión</strong>, <strong>Reintentar lote</strong>, <strong>Resolver</strong> (pedir propuesta a Astra, pasar a observación o descartar), <strong>Desbloquear en lote</strong> en todas las páginas o <strong>Pedir a Codex</strong> y luego confirmar <strong>Mergear</strong> en PRs del orquestador.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Errores de carga y reintentos</h4>
            <p>Si falla una consulta de lista cuando ya había filas cargadas, el panel conserva esas filas y vuelve los filtros, el proyecto, los botones y la URL al último alcance cargado. En ese aviso, <strong>Reintentar</strong> vuelve a aplicar y consultar el cambio que falló, mientras que <strong>Actualizar panel</strong> refresca el alcance visible. En el detalle de un lote o PR, si falla la carga en vivo, un aviso indica qué datos faltan sobre el resumen guardado y ofrece <strong>Reintentar</strong>.</p>
          </article>
        </div>
        <div class="help-glossary" data-help-item>
          <h4>Estados del PR en la cola</h4>
          <dl class="guide">
            <dt>Elegible</dt><dd>Puede entrar en un lote. Puede esperar un turno, otro PR compatible o el plazo individual.</dd>
            <dt>En curso</dt><dd>El lote está en revisión, CI, merge o cierre. El CI de respaldo en la PC puede continuar mientras otros proyectos usan los turnos disponibles.</dd>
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
              <p>En el respaldo nocturno de Asaichi en la PC, un fallo de un job obligatorio marca la release como <strong>Falló</strong> sin frenar <code>develop</code>; si GitHub confirma una desconexión del runner, Stitch puede repetir una vez los cuatro jobs juntos dentro del plazo.</p>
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
            <p>Se incluyen las ramas <code>stitch/</code> del mismo repositorio (incluso hacia <code>main</code>) y los PRs de integración abiertos registrados por el worker. Las integraciones son de solo lectura y se cuentan aparte en <strong>Integraciones abiertas</strong> (filtrables por <strong>Estado del PR → Integraciones del worker</strong>), excluidas de <strong>PRs abiertos</strong>, <strong>Sin lote</strong> y la métrica <strong>Abiertos</strong>.</p>
          </article>
          <article class="help-card" data-help-item>
            <h4>Integrados, sin integrar y curvas</h4>
            <p>En <strong>Integrados</strong> aparecen los PRs con merge en GitHub o incluidos en un lote integrado para el mismo SHA; el resto queda en <strong>Sin integrar</strong>. Las métricas abarcan ambas listas y un PR puede figurar en varias categorías. Las curvas agrupan los últimos 14 días según la hora de Buenos Aires.</p>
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
</dialog>`;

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
    `${symbols}
<header class="top">
  <div class="wrap flex">
    <a class="home" href="#resumen">${brand}</a>
    ${navigation}
    <div class="account flex">
      ${preview ? '<span class="demo" title="Datos de ejemplo">Demo</span>' : ""}
      <button class="flex" id="worker" aria-haspopup="dialog">${antenna}<span id="worker-label"></span></button>
      <button class="quiet" data-help data-help-topic="auto" aria-haspopup="dialog" title="Cómo funciona Stitch" aria-label="Ayuda">${icon("help")}</button>
      <details class="menu" id="account">
        <summary class="flex" aria-label="Cuenta">${avatar}${icon("down")}</summary>
        <div class="popover">
          <strong>${owner}</strong>
          <button type="button" id="account-service" aria-haspopup="dialog">${icon("pulse")}Estado del servicio</button>
          <a href="/">${icon("pulse")}<span>Salud pública</span>${icon("external")}</a>
          <form action="/dashboard/logout" method="post">${csrf}<button>${icon("logout")}Salir</button></form>
        </div>
      </details>
    </div>
  </div>
</header>
<main class="wrap">
  <div id="notice-live" class="sr-only">
    <div id="notice-status" role="status" aria-live="polite" aria-atomic="true"></div>
    <div id="notice-alert" role="alert" aria-live="assertive" aria-atomic="true"></div>
  </div>
  <div id="notice" class="flex" hidden><span></span>${close}</div>
  <section class="card" id="live-work" aria-labelledby="live-heading">
    <div class="live-head">
      <h2 id="live-heading"><span class="dot" aria-hidden="true"></span>Actividad en vivo</h2>
      <div id="live-views" role="group" aria-label="Vista de actividad">
        <button type="button" aria-controls="live-jobs" aria-pressed="true">En curso <span id="live-count">–</span></button>
        <button type="button" aria-controls="live-waits" aria-pressed="false">En espera <span id="live-wait-count">–</span></button>
        <button type="button" aria-controls="live-projects" aria-pressed="false">Lotes <span id="live-slots">–</span></button>
        <button type="button" aria-controls="live-log" aria-pressed="false">Registro</button>
      </div>
      <span id="live-status" role="status">Conectando…</span>
      <button type="button" id="live-expand" aria-expanded="false" aria-controls="live-content">Ampliar</button>
    </div>
    <div id="live-content">
      <div class="live-list" id="live-jobs" tabindex="0" role="region" aria-label="Trabajo en curso"></div>
      <div class="live-list" id="live-waits" tabindex="0" role="region" aria-label="Esperas y pausas" hidden></div>
      <div class="live-list" id="live-projects" tabindex="0" role="region" aria-label="Lotes por proyecto" hidden></div>
      <div class="live-list" id="live-log" tabindex="0" role="region" aria-label="Últimos 100 eventos del worker" hidden></div>
    </div>
    <button type="button" id="live-summary" aria-controls="live-projects" hidden><span></span><strong>Ver por proyecto →</strong></button>
  </section>
  <section class="hero" id="hero">
    <div class="intro">
      <h1 id="title">Resumen</h1>
      <a class="btn" href="/dashboard/ci">Logs de CI</a>
      <button class="flex" id="refresh" title="Actualizar datos del panel">${icon("refresh")}<span id="stamp"></span></button>
    </div>
    <div class="actions flex">
      <label class="picker btn">${icon("layers")}<span id="repo-label">Todos los proyectos</span>${icon("down")}
        <select id="repo" aria-label="Proyecto"><option value="">Todos los proyectos</option></select>
      </label>
      <button class="btn primary" id="new" aria-haspopup="dialog">${icon("plus")}Crear release</button>
      <button class="btn" id="loop-settings" aria-haspopup="dialog" hidden>${icon("filters")}Configuración</button>
    </div>
  </section>
  <section class="card" id="overview" aria-labelledby="overview-title" hidden>
    <div class="board-head flex">
      <div class="board-heading flex">
        <h2 id="overview-title">Actividad por proyecto</h2>
        <button class="quiet" data-help data-help-topic="resumen" aria-haspopup="dialog" aria-label="Cómo leer la actividad por proyecto">${icon("info")}</button>
        <button id="jump-map" class="text-link" type="button">Ver mapa ${icon("down")}</button>
      </div>
      <button id="global-limits" class="flex" title="Ver límites globales" type="button" aria-haspopup="dialog"></button>
    </div>
    <div id="project-board"></div>
    <div id="summary" aria-label="Actividad del proyecto" role="group" hidden>
      <div>
        <button id="open-pr"></button>
        <button id="integrated-pr" title="Ver PRs integrados"></button>
        <button id="integration-pr" hidden></button>
      </div>
      <div>
        <button id="on-hold"></button>
        <button id="integrated-batches" title="Ver lotes integrados"></button>
      </div>
      <button id="actionable-pr" class="flex" title="Ver PRs con acciones disponibles en Desbloquear en lote"></button>
    </div>
    <div id="overview-schedule" class="flex" hidden>
      <div class="schedule-summary flex">
        ${icon("clock")}
        <span class="schedule-label">Próxima ventana</span>
        <strong id="overview-next-release"></strong>
      </div>
      <a class="text-link" id="overview-releases-link" href="#releases">Ver releases ${icon("arrow")}</a>
    </div>
  </section>
  <section id="metrics" aria-label="Filtrar pull requests"></section>
  ${loops}
  ${flow}
  ${releases}
  <footer class="bottom flex">
    <span>Stitch Orchestrator</span>
    <button class="text-link" data-help data-help-topic="auto" aria-haspopup="dialog">Cómo funciona ${icon("help")}</button>
  </footer>
</main>
${help}
<dialog id="detail" aria-labelledby="detail-title">
  <div class="dialog-header">
    <h2 id="detail-title" tabindex="-1"></h2>
    ${close}
  </div>
  <div id="detail-content"></div>
</dialog>
<dialog id="modal" aria-labelledby="create-title">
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
</dialog>
<script id="dashboard-data" type="application/json">${JSON.stringify(data).replaceAll("<", "\\u003c")}</script>
<script src="${assets.js}" nonce="${nonce}" defer></script>`,
    assets.css,
  );
}
