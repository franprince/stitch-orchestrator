const exclusionLabels = {
  "restricted-paths": "Ruta protegida",
  "astra-manual": "Revisión solicitada por Astra",
  "astra-error": "Error al consultar Astra",
  "too-many-files": "Más de 299 archivos",
  "renamed-files": "Archivo renombrado",
};
function exclusionSummary(e) {
  const primary = e.reasons?.[0];
  const base =
    primary === "astra-manual" && e.astraModel
      ? "Revisión solicitada por " + e.astraModel
      : primary === "restricted-paths" && e.restriction
        ? "Cambio protegido"
        : exclusionLabels[primary] || "Requiere revisión manual";
  let detail = "";
  if (primary === "too-many-files" && e.files) detail = e.files + " archivos";
  else if (primary === "restricted-paths" && e.restricted > 1) detail = e.restricted + " archivos";
  else if (primary === "renamed-files" && e.renamed > 1) detail = e.renamed + " archivos";
  const extra = e.reasons?.length > 1 ? "+" + (e.reasons.length - 1) + " más" : "";
  return [base, detail, extra].filter(Boolean).join(" · ");
}
function exclusionDetail(code, e) {
  if (code === "astra-error")
    return "No se pudo confirmar la evaluación de Astra por un error del proveedor. Podés reintentarla manualmente.";
  if (code === "astra-manual")
    return e.astraReason
      ? (e.astraModel ?? "Astra") + " solicitó revisión manual: " + e.astraReason
      : "Astra no confirmó que el cambio pueda procesarse automáticamente. Revisá el diff en GitHub.";
  if (code === "restricted-paths") {
    if (e.restriction) return e.restriction;
    return e.restricted > 1
      ? "Modifica " + e.restricted + " rutas protegidas o no válidas."
      : "Toca una ruta protegida o no válida.";
  }
  if (code === "too-many-files")
    return (
      "Supera el máximo de 299 archivos modificados" +
      (e.files ? " (" + e.files + " archivos)." : ".")
    );
  if (code === "renamed-files") {
    return e.renamed > 1
      ? "Incluye " + e.renamed + " archivos renombrados, que no se agrupan automáticamente."
      : "Incluye un archivo renombrado, que no se agrupa automáticamente.";
  }
  return "No cumple las reglas de agrupación automática.";
}
const waitCopy = {
  "scope-repair": {
    summary: "Corrección automática en cola",
    detail:
      "El diff original sigue rechazado. Opus deberá proponer una corrección aislada y el worker volverá a comprobar el riesgo antes de actualizar la rama.",
  },
  "astra-backoff": {
    summary: "Reintento automático pendiente",
    detail: "El proveedor limitó las consultas. El worker volverá a evaluar el mismo diff.",
  },
  "astra-pending": {
    summary: "Astra está evaluando el diff",
    detail: "Astra evaluará el diff antes de la revisión configurada.",
  },
  "astra-unavailable": {
    summary: "Evaluación sin confirmar",
    detail: "Falta confirmar el diff o la respuesta de Astra. El worker volverá a comprobarlo.",
  },
  integrating: {
    summary: "Integración en curso",
    detail:
      "Este PR es apto, pero hay un PR de integración abierto en este proyecto. Stitch retomará la cola cuando termine.",
  },
  "file-overlap": {
    summary: "Comparte archivos con otro PR",
    detail:
      "Este PR es apto, pero comparte archivos con otro PR seleccionado en el último ciclo. Stitch lo volverá a evaluar más adelante.",
  },
  "batch-capacity": {
    summary: "Sin lugar en este ciclo",
    detail: "Este PR es apto. No entra en el lote actual y queda para otro ciclo.",
  },
  reserved: {
    summary: "Recuperación en curso",
    detail: "Este PR está reservado mientras se recupera una integración anterior.",
  },
  "patch-review": {
    summary: "Parche pendiente de validar",
    detail: "El worker necesita el diff completo y la versión del archivo para evaluar el riesgo.",
  },
  "incomplete-files": {
    summary: "Archivos pendientes de validar",
    detail:
      "GitHub no devolvió el listado completo de archivos para validar este PR. El worker volverá a comprobarlo.",
  },
};
function waitInfo(e, size) {
  if (e.reason === "astra-pending" || e.reason === "astra-unavailable") return waitCopy[e.reason];
  if (size?.individual && (e.status === "eligible" || e.reason === "batch-capacity"))
    return {
      summary: "Revisión individual",
      detail: `Este PR se revisa por separado por su tamaño (${size.lines} líneas en ${size.files === 1 ? "1 archivo" : size.files + " archivos"}). El límite de líneas solo se aplica al agrupar varios PRs.`,
    };
  if (e.status === "eligible") {
    return {
      summary: "Apto · próximo ciclo",
      detail: "Este PR es apto para agrupación automática. " + batchRule(),
    };
  }
  if (e.reason === "solo-wait") {
    const left = e.until ? Math.ceil((e.until - Date.now()) / 60000) : 0;
    return left > 0
      ? {
          summary: "En espera · faltan " + left + " min",
          detail: size?.individual
            ? `Faltan ${left} min para cumplir el plazo de revisión individual. Este PR se revisa por separado por su tamaño.`
            : "Este PR está en espera (faltan " +
              left +
              " min) por si aparece otro PR compatible antes de revisarlo solo.",
        }
      : {
          summary: "Listo para el próximo ciclo",
          detail: "Este PR ya cumplió la espera y puede entrar en el próximo ciclo.",
        };
  }
  if (Object.hasOwn(waitCopy, e.reason)) return waitCopy[e.reason];
  return { summary: "En espera", detail: batchRule() };
}

Object.assign(globalThis, { exclusionDetail, exclusionSummary, waitInfo });
