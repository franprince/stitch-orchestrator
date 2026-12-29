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
      <button class="quiet" data-help aria-haspopup="dialog" aria-label="Cómo funciona el orquestador" title="Cómo funciona el orquestador">${icon("info")}</button>
      <button class="dependabot-chip" id="dependabot-active" type="button" aria-haspopup="dialog" hidden><span class="dot" aria-hidden="true"></span><span>Dependabot activo</span></button>
    </div>
    <div class="switch flex" id="modes" role="group" aria-label="Vista de lotes">
      <button id="groups">Lotes</button>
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
      <label class="sort-picker btn" title="Ordenar">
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
                <option value="opus">Opus</option><option value="unknown">Modelo sin registrar</option>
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
    <div class="flex">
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
  <div class="dialog-header">
    <h2 id="guide" tabindex="-1">Cómo funciona Stitch</h2>
    ${close}
  </div>
  <div class="dialog-body">
  <h3>Actividad por proyecto</h3>
  <p>Los enlaces de GitHub y Loops usan la cuenta configurada en el worker. Para importar una app, elegí un repositorio de esa cuenta. La dirección del perfil por sí sola no identifica un repositorio.</p>
  <p><strong>Actualizar panel</strong> renueva los datos de los proyectos y los lotes. Para ver cambios en la interfaz, como íconos nuevos, recargá la pestaña del navegador.</p>
  <p>Con el despliegue automático activo, los cambios exclusivos del panel se publican tras verificar el merge a <code>develop</code>. Si falla el despliegue, se restaura la versión anterior. Los lotes siguen en curso y la sesión depende del worker, que se actualiza manualmente.</p>
  <p>En <strong>Resumen → Configurar</strong> o <strong>Configuración → Proyectos</strong>, elegí quién selecciona tareas, revisa tareas y PRs, evalúa el alcance y da segundas opiniones. Para cambiar varios proyectos juntos, elegí <strong>Todos los proyectos de Loops</strong> en el menú Proyecto y confirmá con <strong>Aplicar a N proyectos</strong>. Los proyectos sin rutina válida quedan fuera. <strong>Todo con Codex</strong> espera a la PC sin recurrir a Claude. Usá <strong>Todo con Claude</strong> para volver después de la renovación. Los lotes y Dependabot se gestionan por separado. Los pedidos ya enviados conservan su revisor. <strong>Solo GitHub</strong> desactiva nuevos respaldos de CI de PRs en la PC y mantiene los checks obligatorios.</p>
  <p>En Bookmark Save, el worker selecciona hasta cuatro PRs aprobados y compatibles antes de preparar una rama de integración. El CI comprueba el resultado combinado. El lote tiene una hora desde la última espera confirmada de la PC y un máximo de 24 horas en total. Si falla, el worker separa los PRs. Un rechazo de facturación verificado habilita el CI directo en la PC durante una hora para los PRs de Loop. El agente conectado revisa el plazo cada minuto. Una vez vencido, el siguiente trabajo prueba GitHub. <strong>Solo GitHub</strong> desactiva el envío directo. Las pruebas siguen siendo obligatorias.</p>
  <p>El tope de Claude cuenta los envíos de rutinas de Loops y opiniones de Dependabot en 5 horas, incluso sin confirmar. Vacío conserva los límites horarios. Cero frena nuevos envíos de ese grupo a Claude. El consumo de la suscripción, los lotes y las consultas de API se contabilizan por separado. <strong>Límites globales</strong> reúne los ajustes compartidos.</p>
  <p>En <strong>Configuración</strong>, si un valor es inválido el aviso aparece en el formulario y podés corregirlo y volver a guardar sin actualizar el panel (los ceros a la izquierda en enteros no negativos se normalizan). Si otra pestaña cambió la configuración, el formulario pide <strong>Actualizar panel</strong> antes de guardar de nuevo; en <strong>Proyectos</strong> podés cambiar de pestaña, de proyecto o abrir el <strong>Selector de modelos</strong> salvo mientras se está guardando, confirmando con <strong>Descartar cambios</strong> si hay ediciones pendientes.</p>
  <p>En <strong>Resumen</strong>, elegí un proyecto para ver sus PRs abiertos o un contador para ir a esa cola. La búsqueda, los filtros y la página del mapa solo afectan la lista inferior. <strong>Global</strong> abre los límites compartidos de tareas, lotes y revisiones.</p>
  <p><strong>Loops</strong> muestra cuántos objetivos están en estado óptimo. Abrí el detalle para revisar tareas y avisos. Si GitHub omite datos de <code>develop</code>, el worker puede comprobar archivos idénticos o reconstruir un parche de texto a partir de versiones verificadas. Si solo avanzó <code>develop</code>, el worker renueva las aprobaciones compatibles en un mismo grupo por proyecto. Si vence la revisión del lote, puede retomar cada PR por separado. Para cambios protegidos puede pedir una versión acotada. Si Stitch responde sin cambiar el commit y persiste un problema de regresión o de archivos protegidos, puede pedir una sola aclaración por tarea tras 15 minutos. Tras 24 horas sin novedades en una tarea activa sin PR, puede pedir una actualización en esa tarea. Si el reintento vence sin un veredicto, espera nueva evidencia antes de pedir una corrección. Ante HTTP 429 de Stitch, el worker respeta <code>Retry-After</code> desde la respuesta (5 minutos por defecto, hasta 1 hora). Pausa los sondeos, inicios, políticas y envíos de feedback. Si Stitch limita el descarte de una sugerencia, solo espera esa sugerencia. El plazo se conserva tras un reinicio y la consulta al modelo sigue vigente. Los rechazos permanentes 4xx de Loop quedan registrados sin reintentos automáticos; desde los avisos o el historial de descartes podés reintentar el descarte u ocultar el aviso. Las políticas y el feedback solo se escriben en workspaces configurados o en workspaces importados cuya rama base se confirma como <code>develop</code> antes de cada envío. Las aprobaciones de Loop persisten 15 minutos ante reinicios. <strong>Actualizar loops</strong> y las acciones manuales en Loops (iniciar tareas, guardar límites, reintentar descartes o cancelar pedidos en cola) interrumpen las consultas automáticas a APIs de modelos en curso para responder antes. La consulta interrumpida puede volver a intentarse en un ciclo posterior, pero sigue contando en el cupo de <strong>Consultas por API en 24 h</strong>; un disparo de rutina de Claude ya enviado se deja terminar para conservar su sesión y evitar duplicados. En <code>#loops</code>, los filtros activos (<code>repo</code>, <code>loop</code>, <code>tab</code>, <code>advice</code>, <code>history</code>, <code>q</code> y <code>page</code>) se reflejan en la URL para conservar la vista al recargar o compartir enlaces; la selección automática inicial omite <code>tab</code>, los valores inválidos o de otra pestaña se ignoran y se limpian, las páginas fuera de rango se ajustan y un <code>loop</code> eliminado muestra aviso y se quita de la URL.</p>
  <p><strong>Post-merge</strong> muestra el resultado de los checks de la rama publicada y dónde se ejecutaron. Abrí el detalle para ver el commit, los jobs en GitHub o en la PC y el intento original. «Sin ejecutar» indica que el job todavía no tuvo un runner o no llegó a arrancar.</p>
  <p>En <strong>Revisión y CI</strong> podés abrir el lote en curso. El CI en la PC libera el turno global y espera resultados para el mismo commit. Con el monitor activo, la PC ajusta la VM entre 2 y 6 GiB según los recursos disponibles. Con menos de 4 GiB disponibles espera para iniciarla. A los 80 °C pausa el trabajo. En PRs y lotes de Loop con CI administrado, si solo fallan pruebas de Vitest por timeout durante una pausa térmica comprobada, Stitch puede repetir el CI una vez. Espera un minuto por debajo de 76 °C y exige que el nuevo intento pase. <strong>Última publicación</strong> abre la release o el estado del despliegue directo en Dokploy.</p>
  <p>El contador <strong>con acciones de lote</strong> reúne PRs de varias colas. Por ejemplo, un PR elegible puede tener conflictos y uno bloqueado puede esperar un reintento automático. Abrí el contador para revisar cuáles admiten acciones.</p>
  <h3>Mapa de lotes</h3>
  <p>El mapa muestra cada PR en su último lote. El ícono del revisor distingue a Codex, Claude y OpenAI. <strong>Mixto</strong> indica que el lote combina revisores. Abrí la fila para ver el lote completo. Para consultar intentos anteriores, buscá el código del lote o filtrá por <strong>Reemplazado</strong>. Los números de PR en la lista abren GitHub.</p>
  <ol class="steps">
    <li>${icon("layers")}<strong>Selección de PRs</strong>
      <p>Los PRs de ramas <code>stitch/</code> del mismo proyecto deben apuntar a <code>develop</code>. Si alguno llega a <code>main</code>, el orquestador corrige la base cada cinco minutos. <span id="batch-rule"></span> Omite borradores y cambios fuera de los límites permitidos.</p>
    </li>
    <li>${icon("workflow")}<strong>Revisión e integración</strong>
      <p>Si el proyecto usa revisión individual, cada PR necesita aprobación antes de la integración. La rutina de Claude prepara el commit con Sonnet para cambios habituales y Opus para backend, casos complejos y reintentos. En un lote de un solo PR con CI habilitado para <code>stitch-ci</code>, el worker usa el PR original y agrega un commit solo si hay ajustes. Los demás lotes usan un PR de integración.</p>
    </li>
    <li>${icon("check")}<strong>CI y merge en develop</strong>
      <p>Con los checks en verde y sin cambios solicitados, se hace squash del commit verificado en <code>develop</code>. Si se usó otro PR para integrar, el worker cierra los originales que siguen en la versión revisada. Si GitHub interrumpe la ejecución sin fallos en los jobs, el worker puede volver a pedir CI una vez para el mismo PR aprobado con <code>stitch-ci</code>. Conserva la revisión y exige checks nuevos. Si vuelve a interrumpirse, revisá Actions y usá <strong>Reintentar CI</strong> en el detalle del lote. Un fallo de pruebas admite una corrección con Opus. Ante un conflicto, los PRs aptos vuelven a revisarse de a uno con Opus. El panel enlaza cada nuevo intento con el anterior. Si vuelve a fallar, otra revisión automática requiere un nuevo commit. Los cambios sensibles requieren inspección.</p>
    </li>
    <li>${icon("rocket")}<strong>Release a main</strong>
      <p>Según el horario de cada proyecto en Buenos Aires, o por pedido manual, se buscan cambios en <code>develop</code>. La release tiene su propio PR, checks y verificación de producción.</p>
      <p>En el respaldo de Asaichi en la PC, si un job obligatorio se ejecutó y terminó con error, la release pasa a <strong>Falló</strong> y los lotes de <code>develop</code> pueden continuar. Si GitHub confirma una desconexión del runner, Stitch puede repetir una vez los cuatro jobs de la última release nocturna dentro de su plazo. Un vencimiento en otro job del mismo intento requiere confirmación de GitHub. Los cuatro deben pasar juntos. Un error de tests impide el reintento.</p>
    </li>
  </ol>
  <h3>Procesamiento de los PRs</h3>
  <p>En <strong>Resumen</strong>, los turnos son globales aunque filtres el mapa. Si todos los PRs elegibles pertenecen a proyectos con un lote activo, los demás turnos quedan libres. El primer proyecto que Loop verifica rota en cada sondeo. El resumen de esperas sobre el mapa distingue los PRs que esperan la revisión de Loop, que tiene su propio cupo. Para consultar el motivo, abrí un lote o tocá el número de elegibles en el tablero.</p>
  <p>En proyectos privados con verificaciones compatibles, buscá <strong>Stitch post-merge</strong> en el commit de GitHub para ver el resultado del respaldo después del merge. Asaichi muestra su verificación en Releases.</p>
  <p>En los PRs de Loops con <strong>Stitch verify</strong>, GitHub puede mostrar un rechazo de facturación junto al reintento aprobado. La PC comprueba ambos jobs y los demás checks. Si cambia <code>develop</code>, se vuelve a pedir CI. Si el PR aprobado es anterior a la instalación de ese workflow, el worker puede actualizar la rama y pedir otra revisión. Ante un fallo de facturación, Stitch debe confirmar que la tarea terminó antes del merge.</p>
  <p>Tras corregir un defecto de Loop, el PR necesita un control de regresión nuevo o reforzado. En pruebas de Python, el worker también reconoce elementos nuevos de conjuntos <code>EXPECTED_*</code> usados en aserciones de igualdad y llamadas dentro de <code>pytest.raises</code>. La revisión debe confirmar que el control cubre el defecto.</p>
  <p>El CI de respaldo en la PC libera el turno. Para un PR original, el proyecto espera el resultado hasta dos horas desde el pedido de CI, sin contar las pausas. La hora indicada marca el límite de esa espera. Antes de iniciar el siguiente lote, el worker vuelve a comprobar la cola y el cupo.</p>
  <p>En <strong>Sin lote</strong> y <strong>Pull requests</strong>, los contadores de PRs sin integrar filtran la lista en el lugar. Cada PR aparece en un solo grupo según su versión actual.</p>
  <dl class="guide">
    <dt>Elegible</dt><dd>Puede entrar en un lote. Puede esperar un turno, otro PR compatible o el plazo individual.</dd>
    <dt>En curso</dt><dd>El lote está en revisión, CI, merge o cierre. El CI de respaldo en la PC puede continuar mientras otros proyectos usan los turnos disponibles.</dd>
    <dt>Bloqueado</dt><dd>Hay una condición pendiente. El motivo indica qué debe cambiar o qué volverá a comprobar el worker.</dd>
    <dt>Manual</dt><dd>Requiere intervención para integrar. Incluye los cambios de archivos protegidos, los que necesitan inspección y los PRs del propio orquestador fuera del flujo automático.</dd>
    <dt>Cerrado</dt><dd>Se cerró sin integrar y ya no participa en la cola.</dd>
  </dl>
  <p>El panel usa la última sincronización de GitHub y las decisiones del worker. Antes de enviar una revisión se vuelven a comprobar los archivos y el CI. Buscá por motivo o usá <code>#270</code> para buscar un número de PR exacto.</p>
  <h3>Clasificación y veredicto</h3>
  <p>La clasificación evalúa cada PR por separado. El borde punteado indica una evaluación preliminar con datos de GitHub hasta que el worker examine el cambio completo.</p>
  <p>Por defecto el modelo y el veredicto corresponden a la rutina del lote. Desde el indicador de estado del worker en la barra superior o en <strong>Cuenta → Estado del servicio → Selector de modelos</strong> podés elegir los revisores por proyecto. Por defecto, Haiku revisa cambios simples y Codex los demás. En la nube solo se pide una revisión de Codex cuando el clasificador lo elige y falta una review para el commit. Opus valida los posibles bloqueos. Si falta evidencia, el lote espera una revisión manual.</p>
  <p>Los filtros se aplican al revisor y al veredicto de cada PR. El lote conserva el resultado de la integración, que puede quedar bloqueada aunque algún PR esté aprobado. El CI, la revisión de GitHub y el merge se muestran aparte.</p>
  <p><strong>Con conflictos</strong> indica que GitHub detectó conflictos con la rama base en la última sincronización. En un PR apto, elegí <strong>Resolver conflictos</strong>, seleccioná un modelo y revisá la propuesta. Git combina los cambios compatibles. El modelo recibe solo los bloques en conflicto con su ruta y hasta 12 líneas de contexto por lado. Solo <strong>Aplicar al PR</strong> actualiza la rama de origen. El nuevo commit debe pasar los controles habituales.</p>
  <p>En un PR de Loops, <strong>Volver a verificar</strong> prioriza el commit actual en el próximo ciclo. Si Stitch ya recibió un pedido de finalización, se consulta su estado sin repetir el mensaje.</p>
  <p>En una recuperación automática en cola, Loop evalúa cada PR con los hallazgos actuales, aunque el lote anterior esté bloqueado. Si una integración automática lleva una hora sin resultado, el worker puede reintentarla una vez. Cuando Loop confirma un defecto en un PR y aprueba los demás, solo reintenta los aprobados. Para pedir el reintento manual, abrí el lote y elegí <strong>Reintentar lote</strong>. Solo aparece si queda un intento y la sesión está confirmada. Una nueva sesión de Claude consume cupo.</p>
  <p><strong>Nueva revisión</strong> da prioridad al commit seleccionado. Puede compartir lote con PRs compatibles y respeta las pausas, el cupo y los controles de integración.</p>
  <p><strong>Resolver</strong> permite pedir a Astra una propuesta para un PR bloqueado, pasarlo a observación hasta que lo retomes o descartarlo cerrándolo en GitHub sin integrarlo.</p>
  <p>En <strong>Manuales</strong>, elegí <strong>Reevaluar con Astra</strong> o <strong>Desbloquear en lote</strong> si la revisión quedó sin una decisión. Opus verifica cada PR por separado. Si el cambio exige inspección de datos o backend, tendrás que revisar el candidato antes del merge. Las rutas protegidas quedan excluidas.</p>
  <p><strong>Desbloquear en lote</strong> reúne los PRs de todas las páginas que coinciden con los filtros. Si hay conflictos, revisá las propuestas antes de aplicarlas. Para los bloqueos de revisión, podés pedir una corrección a Astra y Opus o confirmar el cierre en GitHub. Consultá los descartados en <strong>Cerrados</strong>.</p>
  <p><strong>Pedir a Codex</strong> publica <code>@codex review</code> en un PR del orquestador. Si Codex aprueba el commit actual o no encuentra hallazgos, podés elegir <strong>Mergear</strong> y confirmar la integración en <code>develop</code>. La revisión por sí sola nunca hace el merge.</p>
  <h3>Cómo se cuentan los PRs</h3>
  <p>Se incluyen las ramas <code>stitch/</code> del mismo repositorio, incluso hacia <code>main</code>, y los PRs de integración abiertos registrados por el worker. Las integraciones son de solo lectura y se cuentan aparte en <strong>Integraciones abiertas</strong> (filtrables por <strong>Estado del PR → Integraciones del worker</strong>): quedan excluidas de <strong>PRs abiertos</strong>, <strong>Sin lote</strong>, la métrica <strong>Abiertos</strong> y los filtros de estado <strong>Abierto</strong> y <strong>Borrador</strong>. En <strong>Integrados</strong> aparecen los PRs con merge en GitHub o incluidos en un lote integrado para el mismo SHA. Los demás, incluso los cerrados sin integrar, quedan en <strong>Sin integrar</strong>.</p>
  <p>Las métricas abarcan ambas listas. Un PR puede aparecer en varias categorías.</p>
  <dl class="guide">
    <dt>Abiertos</dt><dd>PRs de origen abiertos en GitHub y sin integrar, incluidos los borradores; excluye los PRs de integración del worker.</dd>
    <dt>Revisados</dt><dd>Con revisión en GitHub o resultado de lote validado.</dd>
    <dt>Modificados</dt><dd>Con varios commits o un cambio de SHA observado.</dd>
    <dt>Rechazados</dt><dd>Con etiqueta de rechazo o cambios solicitados vigentes.</dd>
  </dl>
  <p>Las curvas agrupan los PRs actuales por fecha de última actualización en los últimos 14 días. Todas las fechas usan la hora de Buenos Aires.</p>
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
      <button class="quiet" data-help aria-haspopup="dialog" title="Cómo funciona Stitch" aria-label="Ayuda">${icon("help")}</button>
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
  <section class="hero" id="hero">
    <div class="intro">
      <h1 id="title">Resumen</h1>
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
        <button class="quiet" data-help aria-haspopup="dialog" aria-label="Cómo leer la actividad por proyecto">${icon("info")}</button>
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
    <button class="text-link" data-help aria-haspopup="dialog">Cómo funciona ${icon("help")}</button>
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
