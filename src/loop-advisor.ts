import { type LoopTask, type Solution, terminal } from "./loop-api";
import type { Row } from "./metrics";

type Pull = Row & { integrated: boolean };

export type LoopAdvice = {
  verdict: "suggest" | "review" | "reject" | "stale";
  reason: string;
  pr?: number;
};

export const recentSync = (stamp: number, now: number) => stamp <= now && now - stamp < 15 * 60_000;

export const titleKey = (text: string) =>
  typeof text === "string" ? text.normalize().trim().replace(/\s+/g, " ").toLowerCase() : "";
const review = (reason: string, pr?: number): LoopAdvice => ({ verdict: "review", reason, pr });
const stale = (reason: string): LoopAdvice => ({ verdict: "stale", reason });

function sameTitle(row: Pull, viaTask = false): LoopAdvice {
  const status = row.integrated
    ? "integrado"
    : row.state === "OPEN"
      ? "abierto"
      : "cerrado sin integración confirmada";
  return {
    verdict: row.integrated || row.state === "OPEN" ? "reject" : "review",
    reason: viaTask
      ? `Una tarea con el mismo título tiene un PR ${status}.`
      : `El título coincide con un PR ${status}.`,
    pr: row.num,
  };
}

function sameGoal(task: LoopTask, row?: Pull) {
  if (task.state === "PENDING") return review("Hay otra tarea de este objetivo en la cola local.");
  if (task.state === "BLOCKED") return review("Hay una tarea bloqueada en este objetivo.");
  if (task.state === "AWAITING_USER_INPUT")
    return review("Otra tarea del objetivo necesita respuesta.");
  if (row?.state === "OPEN" && !row.integrated) {
    const status = row.conflict
      ? "con conflictos"
      : row.rejected
        ? "con cambios pendientes"
        : "abierto";
    return review(`Este objetivo tiene un PR ${status}.`, row.num);
  }
  if (!terminal.has(task.state)) return review("Ya hay trabajo en curso para este objetivo.");
}

// Index each project's history once. Only the owner can confirm whether
// matching titles actually describe the same change.
export function advisorFor(
  project: {
    paused: boolean;
    ready: boolean;
    at: number;
    tasks: LoopTask[];
    readOnly?: boolean;
    baseBranch?: string;
  },
  rows: Pull[] | undefined,
  now: number,
) {
  if (project.paused) return () => review("El proyecto está en pausa.");
  if (!project.ready || !recentSync(project.at, now))
    return () => stale("Esperá la actualización de Stitch.");
  if (!rows) return () => stale("Esperá la actualización de GitHub.");
  const byTitle = new Map<string, LoopAdvice>();
  const byPR = new Map<number, Pull>();
  const byGoal = new Map<string, LoopAdvice>();
  function remember(title: string, advice: LoopAdvice) {
    const key = titleKey(title);
    const previous = byTitle.get(key);
    if (key && (!previous || (previous.verdict === "review" && advice.verdict === "reject")))
      byTitle.set(key, advice);
  }
  const baseBranch = project.baseBranch || "develop";
  for (const row of rows) {
    if (row.base !== baseBranch) continue;
    byPR.set(row.num, row);
    remember(row.title, sameTitle(row));
  }
  for (const task of project.tasks) {
    const row = task.pr && !task.ambiguousPR ? byPR.get(task.pr) : undefined;
    if (row) remember(task.title, sameTitle(row, true));
    if (!terminal.has(task.state))
      remember(task.title, {
        verdict: "reject",
        reason: "Ya hay una tarea con el mismo título en curso o en cola.",
      });
    else if (task.state === "COMPLETED")
      remember(task.title, review("Hay una tarea con el mismo título sin integración confirmada."));
    else if (task.state === "FAILED")
      remember(
        task.title,
        review("Una tarea con el mismo título falló. Revisá el intento anterior."),
      );
    const related = sameGoal(task, row);
    if (!related) continue;
    for (const goal of task.goals) if (!byGoal.has(goal)) byGoal.set(goal, related);
  }
  return (solution: Solution): LoopAdvice => {
    const key = titleKey(solution.title);
    if (!key) return review("Falta el título para comparar la solución con el historial.");
    const match = byTitle.get(key);
    if (match) return match;
    for (const goal of solution.goals) {
      const related = byGoal.get(goal);
      if (related) return related;
    }
    if (solution.risk === "HIGH" || solution.risk === "CRITICAL") {
      const level = solution.risk === "HIGH" ? "alto" : "crítico";
      return review(`Stitch señala riesgo ${level}. Revisá el alcance.`);
    }
    if (solution.risk !== "LOW" && solution.risk !== "MEDIUM")
      return review("Falta la evaluación de riesgo de Stitch.");
    if (project.readOnly) {
      return {
        verdict: "suggest",
        reason:
          project.baseBranch && project.baseBranch !== "develop"
            ? `Sin tareas ni PRs coincidentes en ${project.baseBranch}. Configurá develop como rama base en Stitch para iniciar tareas.`
            : "Sin tareas ni PRs coincidentes. Revisá la rama develop en Stitch y el acceso a GitHub en Elegir repositorios para iniciar tareas.",
      };
    }
    return {
      verdict: "suggest",
      reason: "Sin tareas en curso para el objetivo ni PRs con el mismo título.",
    };
  };
}
