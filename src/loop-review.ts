import type { Database } from "bun:sqlite";
import { maxAutoMergeLines } from "./batch-limits";
import { inspectSource, writablePR } from "./candidate";
import { dependencyCI } from "./dependency-ci";
import { sensitivePatch } from "./eligibility";
import { type API, githubRetryAt, loopPullAPI, publicationAccess } from "./github";
import { type Board, type LoopTask, soleLoopTask } from "./loop-api";
import { loopCI } from "./loop-ci";
import { originalCoverage, type Regression, regressionReview } from "./loop-regression";
import { canAdoptCI, canUpgradeCI, loopFallback, managedWorkflow, trustedCI } from "./managed-ci";
import type { Row } from "./metrics";
import type { ProjectBatch } from "./project-batch";
import { reviewIdentity } from "./project-planner";
import { projectFailure, recoveryKind } from "./project-recovery";
import { fullName } from "./queue";
import { ProjectReviews, type SaveProof, type Verdict } from "./review";
import { githubFeedback, reviewStatus } from "./review/github-review";
import { loopBudget } from "./review/loop-budget";
import { prepareReview } from "./review/primary-review";
import { fingerprint, type LoopEffects } from "./review/receipts";
import { inspectionOnly, type ReviewInput } from "./review/review-model";
import { oid, readProposal, rejectedCheckFiles } from "./review-patch";
export type ReviewConfig = {
  env?: Record<string, string | undefined>;
  request?: typeof fetch;
  client?: (repo: string, num: number, sha: string) => API;
  writer?: (repo: string) => boolean;
};
type ReviewResult = {
  action: "complete" | "hold" | "handoff" | "resume" | "clarify" | "repair" | "obsolete" | "merged";
  note: string;
  path?: string;
  repairBase?: string;
  pending?: boolean;
  queued?: boolean;
  progress?: boolean;
  retainTurn?: boolean;
  synchronize?: boolean;
  revision?: string;
  base?: string;
  regression?: Regression;
  verified?: boolean;
};
const hold = (note: string): ReviewResult => ({ action: "hold", note });
const retain = (note: string): ReviewResult => ({ ...hold(note), retainTurn: true });

export class LoopReview {
  private budget;
  readonly reviews: ProjectReviews;
  constructor(
    private db: Database,
    private effects: LoopEffects,
    private config: ReviewConfig,
  ) {
    this.budget = loopBudget(db);
    this.reviews = new ProjectReviews(effects, config);
  }
  private approvedBeforeRequest(repo: string, num: number, sha: string, created: number) {
    const last = this.db
      .query<{ result: string }, [string, string, number]>(
        "SELECT result FROM loop_effects WHERE repo=? AND kind='routine-review' AND subject=? AND created<=? AND state='sent' ORDER BY created DESC,rowid DESC LIMIT 1",
      )
      .get(repo, repo + "/" + num, created);
    if (!last?.result) return false;
    const review = JSON.parse(last.result);
    return review.pr === num && review.sha === sha && review.vote?.verdict === "approve";
  }

  async inspect(
    repo: string,
    board: Board,
    t: LoopTask,
    row: Row | undefined,
    priorBlock: boolean,
    current: () => boolean,
    verified: () => Promise<boolean>,
    {
      recovery,
      priorRegression,
      reviewOnly,
      collectOnly,
      claimRefresh,
      group,
      access = publicationAccess(repo, this.config.writer),
      admissionOnly,
      signal,
    }: {
      recovery?: string;
      priorRegression?: Regression;
      reviewOnly?: boolean;
      collectOnly?: boolean;
      group?: ProjectBatch;
      access?: ReturnType<typeof publicationAccess>;
      claimRefresh: (base: string, item: ReviewInput, isolated: boolean) => boolean;
      admissionOnly?: {
        base?: string;
        checkSiblingRepair?: boolean;
        queuedRecovery?: boolean;
        splitRepair?: boolean;
      };
      signal?: AbortSignal;
    },
  ): Promise<ReviewResult> {
    const subject = board.workspace + "/" + t.id;
    const inactive =
      t.insights.length > 0 &&
      !t.insights.some((k) => board.activeInsights?.some((i) => i.id === k));
    const task = {
      repo,
      inactive,
      id: t.id,
      title: t.title,
      problem: t.problem,
      summary: t.outcome,
      state: t.state,
      goals: board.goals.filter((g) => t.goals.includes(g.id)).map((g) => g.title),
    };
    const noVote = () =>
      hold(
        this.budget.usage().remaining
          ? "Sin dictamen confirmado del modelo."
          : "Cupo de modelos agotado.",
      );
    const reviewer = this.reviews.forProject(repo);
    const { protectedPR } = access;
    const handoff = access.handoff && !group?.integrating;
    const routine = row?.state === "OPEN" && reviewer.queued;
    if (collectOnly && !routine) return hold("Esperando el resultado de la revisión.");
    if (reviewOnly && (!reviewer.background || !routine || admissionOnly || recovery || inactive))
      return hold("Esperando el turno del proyecto.");
    if (!routine && !reviewer.background) {
      if (!reviewer.available) return hold(reviewer.unavailable);
      if (!this.budget.usage().remaining) return noVote();
    }
    if (!row || row.state === "CLOSED") {
      if ((t.pr && !row) || t.ambiguousPR) return hold("Falta verificar el PR en GitHub.");
      if (!(await verified())) return hold("La tarea cambió.");
      const vote = await this.reviews.opinion(
        repo,
        subject,
        JSON.stringify({ task, closedPR: row?.num, head: row?.sha }),
        [],
        current,
        signal,
      );
      if (!vote) return reviewer.background ? hold(reviewer.pending) : noVote();
      if (vote.verdict === "complete" && t.state === "COMPLETED" && t.outcome && !t.pr)
        return { action: "complete", note: vote.reason };
      if (vote.verdict === "repair" || vote.verdict === "obsolete")
        return { action: vote.verdict, note: vote.reason, revision: fingerprint(task) };
      return hold("Esperando evidencia de la tarea.");
    }
    const { num, sha } = row;
    if (
      githubRetryAt() ||
      row.repo !== repo ||
      t.pr !== num ||
      row.state !== "OPEN" ||
      row.base !== "develop" ||
      !oid.test(sha) ||
      row.draft ||
      (row.scope?.status !== "ok" &&
        !(routine && (row.scope?.status === "inspection" || row.scope?.status === "sensitive"))) ||
      t.ambiguousPR
    )
      return hold("Esperando un PR verificable a develop.");
    // A failure summary only selects the verification path. It cannot prove
    // billing, authorize a runner or mark a task completed.
    const billing =
      t.state === "FAILED" &&
      routine &&
      !inactive &&
      !priorBlock &&
      !protectedPR &&
      access.synchronize &&
      !access.externalWriter &&
      /GitHub Actions/i.test(t.outcome ?? "") &&
      /billing|spending limit|facturaci[oó]n/i.test(t.outcome ?? "");
    const requestKey = fingerprint(num, sha);
    const resume = this.effects.receipt(repo, "ci-completion", subject, requestKey);
    const requested = resume ?? this.effects.receipt(repo, "fix", subject, requestKey);
    if (resume && resume.state !== "retry" && t.state !== "COMPLETED")
      return {
        progress: resume.state === "sent",
        retainTurn: resume.state === "unknown",
        ...hold(
          resume.state === "sent"
            ? "Esperando que Stitch confirme la finalización de la tarea."
            : resume.state === "refused"
              ? "Stitch rechazó la solicitud."
              : "Pedido de finalización sin confirmar.",
        ),
      };
    const splitWait = "Se espera otro commit en la rama original tras el reintento del lote.";
    if (
      admissionOnly?.splitRepair &&
      (!routine || inactive || t.remoteArchived || requested?.state === "retry")
    )
      return hold(splitWait);
    const requirement =
      requested &&
      this.db
        .query<{ data: string }, [string, string]>(
          "SELECT data FROM loop_regressions WHERE subject=? AND sha=?",
        )
        .get(fingerprint(repo, board.workspace, t.id, t.assessment, t.pr), sha);
    // Old reminders could miss a lint rule or a new interaction. Never reinterpret a
    // finding on this commit as a reminder for an earlier diagnosis.
    const reminder =
      requirement &&
      group &&
      priorRegression &&
      (!priorRegression.inlineEvidence || !priorRegression.interactionEvidence) &&
      priorRegression.head !== sha &&
      oid.test(priorRegression.head) &&
      priorRegression.path &&
      requirement.data === JSON.stringify({ ...priorRegression, reminded: true }) &&
      !resume &&
      !priorBlock &&
      !admissionOnly &&
      !recovery &&
      !row.rejected &&
      row.scope?.status === "ok" &&
      soleLoopTask(board, t) &&
      this.effects.receipt(repo, recoveryKind, subject, requestKey);
    const recheck =
      !!reminder &&
      reminder.state === "sent" &&
      t.updated > reminder.created &&
      !!requested &&
      reminder.created >= requested.created &&
      t.state === "COMPLETED" &&
      !!t.outcome?.trim();
    // Stitch can finish a blocked task on the same head after reporting
    // a billing refusal. Revisit an approval, never a repair or lost send.
    const revisit =
      !inactive &&
      requested?.state === "sent" &&
      routine &&
      !protectedPR &&
      !access.externalWriter &&
      (t.state === "COMPLETED" || billing) &&
      t.updated > requested.created &&
      (!requirement || recheck) &&
      this.approvedBeforeRequest(repo, num, sha, requested.created);
    // A response alone cannot clear a finding. Give the original task
    // one chance to publish the requested change after the push window.
    const clarify =
      !inactive &&
      !revisit &&
      routine &&
      !admissionOnly &&
      !resume &&
      !priorBlock &&
      !billing &&
      !row.rejected &&
      !t.remoteArchived &&
      t.assessment &&
      t.insights.length &&
      requested?.state === "sent" &&
      (t.state === "COMPLETED" || t.state === "FAILED") &&
      t.outcome?.trim() &&
      t.updated > requested.created &&
      Date.now() - t.updated >= 15 * 60_000 &&
      (requirement || row.scope?.status === "sensitive") &&
      t.insights.every((k) => board.activeInsights?.some((i) => i.id === k)) &&
      !board.tasks.some(
        (other) =>
          other.id !== t.id &&
          !other.remoteArchived &&
          other.insights.some((k) => t.insights.includes(k)),
      );
    if (clarify) {
      const prior = this.effects.receipt(repo, "repair-followup", subject, "once");
      if (prior && prior.state !== "retry")
        return (prior.state === "unknown" ? retain : hold)(
          prior.state === "sent"
            ? "Aclaración enviada. Esperando otro commit."
            : prior.state === "refused"
              ? "Stitch rechazó la solicitud."
              : "Aclaración sin confirmar.",
        );
    }
    if (!inactive && requested && requested.state !== "retry" && !revisit && !clarify)
      return (requested.state === "unknown" ? retain : hold)(
        requested.state === "sent"
          ? "Corrección solicitada. Esperando otro commit."
          : requested.state === "refused"
            ? "Stitch rechazó la solicitud."
            : "Corrección sin confirmar. Esperando otro commit.",
      );
    const api = (this.config.client ?? loopPullAPI)(repo, num, sha);
    const path = "pulls/" + num;
    const source = await inspectSource(api, repo, num, sha);
    const protectedChange =
      row.scope?.status === "sensitive" &&
      (source.item ? !!source.item.exampleBlobs : source.status === "sensitive");
    if (clarify) {
      const regression =
        requirement && row.scope?.status === "ok" && source.item && !source.item.exampleBlobs;
      if (
        !(protectedChange || regression) ||
        !current() ||
        !(await verified()) ||
        !current() ||
        !writablePR(await api(path), repo, num, sha) ||
        !current()
      )
        return hold("Falta confirmar la corrección pendiente.");
      return {
        action: "clarify",
        note:
          "GitHub aún muestra el mismo commit " +
          sha +
          " después de la respuesta. En la rama original, " +
          (protectedChange
            ? "buscá una alternativa limitada al código de aplicación y pruebas permitidos. Revertí solo los cambios propios en archivos protegidos."
            : "publicá la corrección con una aserción de regresión nueva o reforzada que falle con el defecto y pase tras corregirlo. Citar una prueba existente no cambia el parche.") +
          " Si no es viable, dejá la rama intacta y explicá el impedimento. No crees PRs ni commits vacíos, no modifiques protecciones ni integres cambios.",
      };
    }
    if (
      !admissionOnly &&
      routine &&
      protectedChange &&
      !inactive &&
      !row.rejected &&
      current() &&
      (await verified()) &&
      current() &&
      writablePR(await api(path), repo, num, sha) &&
      current()
    )
      return {
        action: "repair",
        note: "Acotá la propuesta a los archivos de aplicación y pruebas permitidos. Excluí cambios de infraestructura, archivos protegidos, secretos y renombres. Conservá los controles y verificá el resultado en esta rama.",
        revision: fingerprint(num, sha),
      };
    if (
      !source.item ||
      row.scope.status === "sensitive" ||
      (!routine && inspectionOnly(source.item))
    )
      return hold("Inspección protegida del cambio.");
    const item = source.item;
    const narrowScope = inspectionOnly(item) || row.scope?.status === "inspection";
    const repairOnly = narrowScope
      ? "Reducí el cambio de backend a una mejora autónoma de hasta " +
        maxAutoMergeLines +
        " líneas con sus pruebas, sin eludir controles."
      : recovery;
    if (routine && item.exampleBlobs)
      return hold("La plantilla de entorno requiere una revisión con datos ocultos.");
    const pull = source.pull;
    const target = pull.base?.sha;
    const valid = (p: Awaited<ReturnType<API>>) =>
      writablePR(p, repo, num, sha) && p.head.ref === item.branch && p.base.sha === target;
    if (!oid.test(target) || !valid(pull) || !current())
      return hold("Esperando la base actual de develop.");
    const [branch, feedback, taskValid] = await Promise.all([
      api("branches/develop"),
      githubFeedback(api, item),
      verified(),
    ]);
    const base = branch.commit.sha;
    if (!oid.test(base) || !current()) return hold("Esperando la base actual de develop.");
    // GitHub can retain an earlier base snapshot even on a clean PR. Prove
    // ancestry before reviewing the live target. Never substitute the old
    // snapshot for the base used by the diff, routine, CI or final check.
    let addedWorkflow: string | undefined;
    let changedWorkflow: string | undefined;
    const earlierBase = (ancestry: Awaited<ReturnType<API>>, parent: string) => {
      return (
        ancestry?.base_commit?.sha === parent &&
        ancestry.merge_base_commit?.sha === parent &&
        ancestry.status === "ahead" &&
        ancestry.behind_by === 0 &&
        Number.isSafeInteger(ancestry.ahead_by) &&
        ancestry.ahead_by >= 1 &&
        current()
      );
    };
    const verifyBase = async () => {
      const ancestry = await api("compare/" + target + "..." + base + "?per_page=1");
      const additions = Array.isArray(ancestry?.files)
        ? ancestry.files.filter((file: { filename: string }) => file?.filename === managedWorkflow)
        : [];
      if (additions.length === 1 && additions[0].status === "added" && oid.test(additions[0].sha))
        addedWorkflow = additions[0].sha;
      if (
        additions.length === 1 &&
        additions[0].status === "modified" &&
        oid.test(additions[0].sha)
      )
        changedWorkflow = additions[0].sha;
      return earlierBase(ancestry, target);
    };
    const reviewing = !!feedback.running || reviewStatus(row).pending;
    group?.setPending(num, sha, "reviewing", reviewing);
    if (reviewing) return retain("Esperando la revisión de GitHub.");
    if (feedback.summary?.state === "UNKNOWN")
      return feedback.summary.completedWithoutVerdict
        ? hold("La revisión de GitHub terminó sin un veredicto verificable. Falta nueva evidencia.")
        : retain("Esperando la revisión de GitHub.");
    if (!taskValid) return hold("Cambió la tarea o el PR.");
    const [baseResult, proposalResult] = await Promise.allSettled([
      target !== base && !protectedPR ? verifyBase() : Promise.resolve(true),
      readProposal(api, repo, base, item),
    ]);
    // A missing diff says nothing about an outstanding check or write.
    const incomplete = () =>
      (group?.retainedTurn(num) ? retain : hold)(
        "No se pudo verificar el diff. Se volverá a consultar.",
      );
    if (
      baseResult.status === "rejected" ||
      !baseResult.value ||
      proposalResult.status === "rejected"
    )
      return incomplete();
    const proposal = proposalResult.value;
    // Never forward a screened patch, including its context. Only the
    // submitted change can justify a request to narrow the original PR.
    if (
      proposal.files.some((file) => typeof file.patch === "string" && sensitivePatch(file.patch))
    ) {
      if (
        !routine ||
        admissionOnly ||
        inactive ||
        row.rejected ||
        (requested && requested.state !== "retry") ||
        feedback.requested ||
        !current() ||
        proposal.files.length !== item.paths.length ||
        new Set(proposal.files.map((f) => f.filename)).size !== item.paths.length ||
        !proposal.files.every(
          (f) =>
            item.paths.includes(f.filename) &&
            !f.previous_filename &&
            typeof f.patch === "string" &&
            ["added", "removed", "modified"].includes(f.status),
        ) ||
        !(await verified()) ||
        !current() ||
        (await api("branches/develop")).commit.sha !== base ||
        !current() ||
        !valid(await api(path)) ||
        !current()
      )
        return hold("Inspección protegida del cambio.");
      return {
        action: "repair",
        note: "El parche contiene texto que podría incluir credenciales. Retirá los datos sensibles y usá datos de prueba sintéticos. Si el texto ya existía, aislá el cambio sin tocarlo. No muestres valores ni alteres las protecciones.",
        revision: requestKey,
        verified: true,
      };
    }

    const finding =
      feedback.verdict === "block" ||
      reviewStatus(row).finding ||
      feedback.summary?.state === "FINDINGS";
    const blocked =
      priorBlock ||
      (t.state !== "COMPLETED" && !billing) ||
      row.conflict ||
      row.rejected ||
      finding ||
      reviewStatus(row).blocked ||
      feedback.requested;
    // A review of an outdated branch would have to run again after its sync.
    // Ask the protected writer to update an unblocked PR first. This grants
    // neither approval nor any other write.
    const sync =
      protectedPR &&
      !collectOnly &&
      (target !== base || proposal.behind) &&
      !blocked &&
      !inactive &&
      !admissionOnly &&
      !repairOnly &&
      row.scope?.status === "ok";
    let prepared: ReturnType<typeof prepareReview> | undefined;
    try {
      if (sync) proposal.validateForSync();
      else prepared = prepareReview(await proposal.forReview());
    } catch {
      return incomplete();
    }
    if (admissionOnly?.base !== undefined && base !== admissionOnly.base)
      return hold("Cambió la base del reintento de CI.");
    const checked = await regressionReview(proposal.files, sha, priorRegression, (rejected, kind) =>
      rejectedCheckFiles(api, base, rejected, kind),
    ).catch(() => undefined);
    if (!checked) return incomplete();
    const { context: regression, defect, missedEvidence } = checked;
    // The reviewer retains the historical diagnosis to assess relevance.
    // A reminder to the writer must not resurrect a verified withdrawn edit.
    const withdrawn =
      priorRegression?.path && regression?.withdrawnTests?.includes(priorRegression.path);
    const outstanding =
      withdrawn && priorRegression
        ? { ...priorRegression, path: undefined, reason: originalCoverage }
        : priorRegression;
    if (recheck && !missedEvidence) return hold("Falta un control nuevo para el defecto original.");
    if (!prepared)
      return {
        ...retain("Se actualizará la rama con develop antes de revisarla."),
        synchronize: !reviewOnly,
      };
    const { evidence, sha256 } = prepared;
    const assessment = {
      task,
      regression,
      ...(repairOnly && { repairOnly }),
      change: JSON.parse(evidence),
      blocked: !!blocked,
      // A clean follow-up comment does not change the diff or its value.
      finding: feedback.path,
      review: blocked ? feedback.digest : undefined,
    };
    const input = JSON.stringify(assessment);
    if (!current()) return hold("Cambió la tarea o el PR.");
    let vote: Verdict | undefined;
    let storedWait: string | undefined;
    let saveProof: SaveProof | undefined;
    if (routine) {
      // Stitch edits its completion summary as work progresses. The reviewer
      // never receives that prose. Retain the task identity, requirements,
      // findings and both revisions, including the full concurrent diff.
      const stable = { ...assessment, task: { ...task, summary: undefined } };
      const reviewEvidence = fingerprint(board.workspace, JSON.stringify(stable), t.assessment);
      if (admissionOnly?.splitRepair) {
        // A sibling consumed the only integration retry. Reuse the exact
        // review or seek one fresh verdict, never chase a moving base.
        if (blocked || repairOnly) return hold(splitWait);
        const target = fingerprint(base, reviewEvidence);
        const pinned = await this.effects.once(
          repo,
          "split-repair",
          repo + "/" + num,
          sha,
          async () => target,
        );
        if (pinned.state !== "sent" || pinned.result !== target || !current())
          return hold(splitWait);
      }
      const result = await this.reviews.inspect(api, {
        createdAt: row.createdAt,
        identity: reviewIdentity(board, t),
        pcOnly: reviewOnly,
        collectOnly,
        repo,
        item,
        base,
        purpose: "review",
        claimRefresh: () => claimRefresh(base, item, !!admissionOnly || !!recovery || !!blocked),
        evidence: reviewEvidence,
        legacyEvidence:
          task.summary === undefined
            ? undefined
            : fingerprint(board.workspace, input, t.assessment),
        proof: {
          patch: sha256,
          // Only a hold can survive a new base with identical evidence.
          // Keep the head, full proposal, concurrent patches and findings.
          hold: fingerprint(board.workspace, t.assessment, {
            ...stable,
            change: { ...assessment.change, base_sha: undefined },
          }),
          ...(feedback.verdict === "uncertain" &&
            feedback.ids.length && { opinion: sha256 + feedback.digest }),
        },
        context: {
          title: t.title.slice(0, 300),
          goals: task.goals.slice(0, 5).map((g) => g.slice(0, 100)),
          inactive,
          blocked: !!blocked,
          regression,
          ...(repairOnly && { repairOnly }),
        },
        signal,
      });
      // A parallel review can only produce an offer or collect a receipt.
      // The exclusive pass must independently verify it before any effect.
      if (reviewOnly || collectOnly)
        return { ...hold(result.note), queued: result.queued, pending: result.pending };
      if (!result.vote) {
        if (!result.verifiedWait || !priorRegression || !group)
          return { ...hold(result.note), pending: result.pending, queued: result.queued };
        // The earlier wait is still a hold. Independently check delivery
        // of the original requirement and the current proposal below.
        const original = this.effects.receipt(
          repo,
          "fix",
          subject,
          fingerprint(num, priorRegression.head),
        );
        if (original?.state !== "sent" || original.created >= t.updated) return hold(result.note);
        storedWait = result.note;
      }
      vote = result.vote;
      saveProof = result.saveProof;
    } else vote = await this.reviews.opinion(repo, subject, input, item.paths, current, signal);
    const revision = fingerprint(num, sha, base);
    const stale = () => hold("Revalidando tarea, revisión y commits.");
    const check = async () => {
      if (!current()) return;
      const [ok, latest, devBranch, p] = await Promise.all([
        verified(),
        githubFeedback(api, item),
        api("branches/develop"),
        api(path),
      ]);
      if (
        !ok ||
        latest.digest !== feedback.digest ||
        latest.requested !== feedback.requested ||
        devBranch.commit.sha !== base
      )
        return;
      if (valid(p) && current() && latest.verdict === feedback.verdict) return p;
    };
    const repair = async (
      note: string,
      regression?: Regression,
      extra?: { path?: string },
    ): Promise<ReviewResult> => {
      if (!(await check())) return stale();
      return {
        action: "repair",
        ...(extra ? { path: extra.path } : {}),
        note,
        regression,
        revision,
        verified: true,
      };
    };
    const key = board.workspace + "/pr/" + num;
    // A wait is not a finding. An independently recorded defect can still
    // need its existing one-shot reminder on the new, verified revision.
    if (
      (vote?.verdict === "wait" || storedWait !== undefined) &&
      !revisit &&
      outstanding &&
      !outstanding.reminded &&
      outstanding.head !== sha &&
      oid.test(outstanding.head) &&
      regression?.checks.length === 0 &&
      routine &&
      group &&
      !protectedPR &&
      !admissionOnly &&
      !recovery &&
      !inactive &&
      !requested &&
      !blocked &&
      !repairOnly &&
      row.scope?.status === "ok" &&
      (!feedback.verdict || feedback.verdict === "ok") &&
      t.state === "COMPLETED" &&
      t.updated > 0 &&
      Date.now() - t.updated >= 15 * 60000 &&
      soleLoopTask(board, t)
    )
      return repair(
        "Sigue pendiente una prueba funcional nueva del objetivo original respecto del commit rechazado. Conservá los controles existentes y cubrí un caso concreto de la funcionalidad solicitada. " +
          outstanding.reason,
        { ...outstanding, reminded: true },
        { path: outstanding.path },
      );
    if (!vote) return storedWait === undefined ? noVote() : hold(storedWait);
    const disapproved = !!(
      vote.verdict !== "approve" ||
      blocked ||
      repairOnly ||
      (priorRegression && !regression?.checks.length)
    );
    if (revisit && disapproved) return hold("Corrección solicitada. Esperando otro commit.");
    if (vote.verdict === "wait" || vote.verdict === "complete") return hold(vote.reason);
    if (
      admissionOnly?.checkSiblingRepair &&
      vote.verdict === "repair" &&
      !blocked &&
      !inactive &&
      !repairOnly &&
      vote.path &&
      item.paths.includes(vote.path) &&
      (await check())
    )
      return {
        ...hold("Se necesita una corrección antes del reintento. " + vote.reason),
        repairBase: base,
      };
    // The worker owns replacement. A verified finding must reach the
    // original task before a changed head can earn fresh admission.
    if (
      admissionOnly?.queuedRecovery &&
      vote.verdict === "repair" &&
      !inactive &&
      !blocked &&
      !repairOnly &&
      !row.rejected &&
      !feedback.requested &&
      !t.remoteArchived &&
      !row.conflict &&
      row.scope?.status === "ok" &&
      vote.path &&
      item.paths.includes(vote.path) &&
      !sensitivePatch(vote.path)
    )
      return repair(vote.reason, await defect(vote.reason, vote.path), { path: vote.path });
    // The old head can receive a fix request, never a new approval or scope proof.
    if (admissionOnly?.splitRepair) return hold(splitWait);
    if (admissionOnly && disapproved)
      return hold("El lote en cola requiere una revisión aprobada del cambio actual.");
    if (vote.verdict === "obsolete") {
      if (target !== base && (!routine || (protectedPR && !(await verifyBase())))) return stale();
      if (feedback.verdict === "pending" || !(await check()) || !current()) return stale();
      const receipt = await this.effects.once(repo, "close", key, sha, async () => {
        const p = await api(path, "PATCH", { state: "closed" });
        if (p?.number !== num || p.state !== "closed" || p.merged !== false || p.head?.sha !== sha)
          throw Error("Unconfirmed close");
        return vote.reason;
      });
      if (receipt.state === "deferred") return hold(receipt.note);
      return (receipt.state === "unknown" ? retain : hold)(
        receipt.state === "sent"
          ? "Cierre confirmado. Sincronizando con Stitch."
          : "Cierre por confirmar.",
      );
    }
    if (inactive) return hold("La sugerencia ya no está activa. Se espera confirmar el descarte.");
    // An approval alone cannot clear a defect. Apply this before saving
    // reusable routine proofs, handing off to batches or merging directly.
    if (outstanding && !regression?.checks.length && !repairOnly && !row.conflict) {
      if (withdrawn && !blocked && !requested && soleLoopTask(board, t)) {
        // A fresh, in-scope finding remains actionable on its own merits.
        if (vote.verdict === "repair" && item.paths.includes(vote.path))
          return repair(vote.reason, await defect(vote.reason, vote.path), { path: vote.path });
        return repair(originalCoverage, { ...outstanding, reminded: true });
      }
      // A base sync can change the head without adding a single test. A
      // verified new revision can receive one request under its own fix key.
      if (
        outstanding.reminded &&
        group &&
        !admissionOnly &&
        !revisit &&
        !requested &&
        !row.rejected &&
        !feedback.requested &&
        soleLoopTask(board, t)
      )
        return repair(
          vote.verdict === "repair"
            ? vote.reason
            : "El commit nuevo sigue sin una aserción de regresión nueva o reforzada frente al defecto original. Sincronizá develop sin modificar sus controles y cubrí un caso concreto del comportamiento original. " +
                outstanding.reason,
          outstanding,
          { path: vote.verdict === "repair" ? vote.path : outstanding.path },
        );
      if (outstanding.reminded)
        return hold("Falta un control de regresión nuevo o reforzado para el defecto original.");
      return repair(
        "Falta el control de regresión. Usá una aserción en un archivo de pruebas, una regla de lint con nivel de error o un validador que falle al detectar el problema. " +
          outstanding.reason,
        { ...outstanding, reminded: true },
        { path: outstanding.path },
      );
    }
    if (vote.verdict === "repair" || blocked || repairOnly) {
      const note =
        vote.verdict === "repair"
          ? vote.reason
          : repairOnly || "Revisá los conflictos y hallazgos pendientes en GitHub.";
      const required = !narrowScope && (finding || (vote.verdict === "repair" && !row.conflict));
      const location = vote.verdict === "repair" ? vote.path : feedback.path;
      const path =
        item.paths.includes(location) && !sensitivePatch(location) ? location : undefined;
      const requirement = required ? await defect(note, path) : undefined;
      return repair(note, requirement, { path });
    }
    if (feedback.verdict === "pending") return retain("Revisión de GitHub pendiente.");
    if (!handoff && (row.reviewDecision === "REVIEW_REQUIRED" || feedback.verdict === "uncertain"))
      return hold("Esperando una revisión obligatoria.");
    if (!(await check())) return stale();
    if (handoff)
      await saveProof?.(protectedPR && feedback.verdict === "uncertain", feedback.digest);
    if (
      billing &&
      (pull.head.repo?.private !== true ||
        pull.base.repo?.private !== true ||
        pull.base.repo.full_name !== fullName(repo))
    )
      return hold("Falta verificar el proyecto privado.");
    const synchronize = async (): Promise<ReviewResult | "updated" | undefined> => {
      // A labeled retry on a stale PR can still target the old merge ref.
      // Only synchronize approved managed PRs with an unstarted check or
      // a verified workflow addition. The new head needs fresh review and CI.
      if (target !== base && routine && access.synchronize && item.branch!.startsWith("stitch/")) {
        const old = { repo, pr: num, head: sha, branch: item.branch!, base: target };
        const privatePR = pull.head.repo?.private === true && pull.base.repo?.private === true;
        let previous = loopFallback(this.db, repo, num, item.branch!, sha, target).previous;
        let adopt = false;
        if (privatePR && changedWorkflow) {
          adopt = await canUpgradeCI(api, old, base, changedWorkflow);
          if (!adopt) return hold("Falta verificar el cambio del workflow de CI.");
        } else if (privatePR && !previous) {
          if (addedWorkflow) {
            adopt = await canAdoptCI(api, old, base, addedWorkflow);
            if (!adopt) return hold("Falta verificar la incorporación del workflow de CI.");
          } else {
            // A repair may have run on the old base. Never dispatch that pair.
            const prior = await dependencyCI(api, old);
            if (prior.state === "waiting") previous = prior.pc;
          }
        }
        if (adopt || (previous && !previous.custom)) {
          if (!adopt && !(await trustedCI(api, base, sha)))
            return hold("Falta verificar el workflow de CI.");
          const latest = await check();
          if (
            latest?.mergeable !== true ||
            latest.requested_reviewers?.length !== 0 ||
            latest.requested_teams?.length !== 0 ||
            latest.base.repo?.full_name !== fullName(repo) ||
            latest.base.repo.private !== true ||
            latest.head.repo?.private !== true ||
            !current()
          )
            return stale();
          const refresh = await this.effects.once(
            repo,
            "loop-update-branch",
            key,
            revision,
            async () => {
              await api(path + "/update-branch", "PUT", { expected_head_sha: sha });
              return sha;
            },
          );
          if (refresh.state === "deferred") return hold(refresh.note);
          if (refresh.state === "sent") return "updated";
          return retain("Actualización de la rama sin confirmar.");
        }
      }
    };
    if (group && !admissionOnly && !group.solo(num, sha)) {
      if (billing || revisit) {
        group.individual(num, sha);
        return hold("Esperando turno de verificación individual.");
      }
      if (
        t.state !== "COMPLETED" ||
        t.remoteArchived ||
        !item.branch?.startsWith("stitch/") ||
        item.branch.startsWith("stitch/integration-")
      )
        return hold("Falta validar la fuente del lote.");
      // Only the scoped Git tree writer requires a private source. The other
      // writers verify their own GitHub permissions again at publication.
      const privateSource = !handoff && (access.combine || group.integrating || group.multiple);
      const sourceCheck = async () => {
        const p = await check();
        if (!privateSource) return p;
        if (
          row.scope?.status === "ok" &&
          p?.mergeable === true &&
          p.requested_reviewers?.length === 0 &&
          p.requested_teams?.length === 0 &&
          p.head.repo?.private === true &&
          p.base.repo?.private === true &&
          p.base.repo.full_name === fullName(repo)
        )
          return p;
      };
      if (privateSource && !(await sourceCheck())) return stale();
      group.offer({
        createdAt: row.createdAt,
        item,
        base,
        check: sourceCheck,
        refresh: async (previous) => {
          // The PR metadata and GitHub's test merge may name different
          // ancestors. Only the live approved develop can be the new base.
          if (!oid.test(previous) || previous === base || target === base || !current())
            return false;
          if (
            previous !== target &&
            !earlierBase(await api("compare/" + previous + "..." + base + "?per_page=1"), previous)
          )
            return false;
          return (await synchronize()) === "updated";
        },
      });
      return hold("Aprobado para integrar en lote. Esperando selección y CI.");
    }
    if (handoff)
      return {
        action: "handoff",
        note: "Cambio útil. Esperando revisión e integración del worker.",
        base,
      };
    const fallback = loopFallback(this.db, repo, num, item.branch!, sha, base);
    const update = await synchronize();
    if (update === "updated")
      return retain("Actualizando la rama con develop. Se requiere nueva revisión y CI.");
    if (update) return update;
    if (billing && (target !== base || !(await trustedCI(api, base, sha))))
      return hold("Falta verificar el workflow de CI.");
    // A completion message alone cannot replace fresh proof of the PC job.
    let activeCI = false;
    const ci = await loopCI(
      api,
      repo,
      num,
      sha,
      base,
      item.branch!,
      {
        ...fallback,
        confirm: (check) => this.effects.commit(repo, () => fallback.confirm(check)),
        save: (pc, running) => {
          if (!pc) return fallback.save();
          this.effects.commit(repo, () => {
            fallback.save(pc, running);
            return true;
          });
        },
        onPending: () => {
          activeCI = true;
        },
      },
      billing || (revisit && !!resume),
      this.config.env,
    ).catch(() => undefined);
    // A failed read neither clears a live check nor renews it indefinitely.
    if (!ci) return retain("CI pendiente, omitido o sin verificar.");
    group?.setPending(num, sha, "checking", activeCI && ci === "blocked");
    if (ci === "blocked")
      return (activeCI ? retain : hold)(
        billing
          ? "Esperando verificación del CI de respaldo en la PC."
          : "CI pendiente, omitido o sin verificar.",
      );
    if (revisit && (ci !== "passed" || !fallback.previous || fallback.previous.custom))
      return retain("Esperando confirmación del respaldo de CI.");
    if (ci === "installation")
      return repair(
        "Falló la instalación de dependencias multimedia antes de ejecutar las pruebas. Verificá la tarea con develop actualizado. No cambies el workflow, la infraestructura ni las protecciones.",
      );
    if (ci === "failed") {
      const note = projectFailure;
      const requirement = await defect(note);
      return repair(note, requirement);
    }
    const p = await check();
    if (p?.mergeable !== true || p.mergeable_state !== "clean") return stale();
    if (billing) {
      if (ci !== "passed" || !fallback.previous || fallback.previous.custom)
        return hold("Esperando que Stitch confirme la finalización de la tarea.");
      return {
        action: "resume",
        note:
          "El CI de respaldo pasó para el commit " +
          sha +
          ". Verificá el resultado y, si la tarea está resuelta, marcala como completada sin modificar la rama ni integrar el PR.",
        verified: true,
      };
    }
    if (t.state !== "COMPLETED") return hold("Esperando la finalización de la tarea.");
    const receipt = await this.effects.once(repo, "merge", key, revision, async () => {
      const response = await api(path + "/merge", "PUT", { sha, merge_method: "merge" });
      if (response?.merged !== true || !oid.test(response.sha)) throw Error("Unconfirmed merge");
      return String(response.sha);
    });
    if (receipt.state === "deferred") return hold(receipt.note);
    group?.setPending(
      num,
      sha,
      "merging",
      receipt.state === "unknown",
      receipt.state === "unknown" ? receipt.created : undefined,
    );
    return receipt.state === "sent"
      ? { action: "merged", note: "Merge confirmado. Sincronizando con Stitch." }
      : retain("Merge por confirmar.");
  }
}
