import { describe, expect, test } from "bun:test";
import { sensitivePatch } from "../eligibility";
import type { Board, LoopTask } from "../loop-api";
import { LoopRegressions } from "../loop-regression";
import type { Row } from "../metrics";
import { projectRecovery } from "../project-recovery";
import { openDatabase } from "../queue";
import { ProjectReviews } from "./index";
import { fingerprint, LoopEffects } from "./receipts";
import { parseDecision, selectionAnswer } from "./selection";
import { routineVote } from "./sessions";
import { isSafeVerdictReason } from "./verdict-safety";
import { completeCodex } from "./workstation";

const syntheticTokenReason = ["Revisar con token", ["ghp", "x".repeat(20)].join("_")].join(" ");
const syntheticBearerReason = ["Revisar con", "Bearer", "x".repeat(24)].join(" ");

const unsafeCases: Array<[string, string]> = [
  ["over 500 characters", "a".repeat(501)],
  ["secret token (sensitivePatch)", syntheticTokenReason],
  ["bearer token (sensitivePatch)", syntheticBearerReason],
  ["less-than markup", "Evitar <script> en el motivo."],
  ["greater-than markup", "Salida > límite esperado."],
  ["backtick markup", "Revisar `src/app.ts` primero."],
  ["http URL", "Ver detalle en http://example.com/pr"],
  ["https URL (mixed case)", "Ver detalle en HTTPS://example.com/pr"],
  ["carriage return", "Primera línea\rSegunda línea"],
  ["newline", "Primera línea\nSegunda línea"],
  ["NUL control character", "Motivo con\0nulo"],
  ["tab control character", "Motivo con\ttabulación"],
  ["ESC control character", "Motivo con\x1bescape"],
  ["DEL control character", "Motivo con\x7fborrado"],
  ["C1 control character (NEL)", "Motivo con\u0085salto"],
];

describe("isSafeVerdictReason", () => {
  test("accepts valid plain-text reasons up to 500 characters", () => {
    expect(isSafeVerdictReason("Cambio verificado con pruebas y sin regresiones.")).toBe(true);
    expect(isSafeVerdictReason("a".repeat(500))).toBe(true);
  });

  test("rejects empty strings", () => {
    expect(isSafeVerdictReason("")).toBe(false);
  });

  test("exercises sensitivePatch with synthetic inputs", () => {
    expect(sensitivePatch(syntheticTokenReason)).toBe(true);
    expect(sensitivePatch(syntheticBearerReason)).toBe(true);
  });

  for (const [label, reason] of unsafeCases) {
    test(`rejects ${label}`, () => {
      expect(isSafeVerdictReason(reason)).toBe(false);
    });
  }
});

describe("routineVote", () => {
  test("accepts safe verdict reasons", () => {
    const body = JSON.stringify({
      verdict: "approve",
      path: "",
      reason: "Cambio mínimo, claro y cubierto por pruebas.",
    });
    expect(routineVote(body, ["src/app.ts"], false)).toEqual({
      verdict: "approve",
      path: "",
      reason: "Cambio mínimo, claro y cubierto por pruebas.",
    });
  });

  for (const [label, reason] of unsafeCases) {
    test(`rejects ${label} with Unsafe routine verdict`, () => {
      const body = JSON.stringify({ verdict: "wait", path: "", reason });
      expect(() => routineVote(body, ["src/app.ts"], false)).toThrow("Unsafe routine verdict");
    });
  }
});

describe("ProjectReviews.opinion", () => {
  function opinionFixture(verdictText: string) {
    const db = openDatabase(":memory:");
    const effects = new LoopEffects(db);
    let thrown: unknown;
    const origOnce = effects.once.bind(effects);
    effects.once = (repo, kind, subject, revision, run, routine, signal) =>
      origOnce(
        repo,
        kind,
        subject,
        revision,
        (() =>
          run().catch((error: unknown) => {
            thrown = error;
            throw error;
          })) as typeof run,
        routine,
        signal,
      );
    const request = (async () =>
      new Response(
        JSON.stringify({
          model: "claude-fable-5-2",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: verdictText }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;
    const reviews = new ProjectReviews(effects, {
      env: { ANTHROPIC_API_KEY: "test-key" },
      request,
    });
    return { db, reviews, getThrown: () => thrown };
  }

  test("accepts safe verdict reasons", async () => {
    const verdict = {
      verdict: "complete" as const,
      path: "",
      reason: "Objetivo verificado sin cambios.",
    };
    const { db, reviews } = opinionFixture(JSON.stringify(verdict));
    try {
      const result = await reviews.opinion(
        "demo",
        "ws/task-1",
        JSON.stringify({ task: { id: "task-1" } }),
        [],
        () => true,
      );
      expect(result).toEqual(verdict);
    } finally {
      db.close();
    }
  });

  for (const [label, reason] of unsafeCases) {
    test(`rejects ${label} with Unsafe verdict`, async () => {
      const verdict = { verdict: "wait", path: "", reason };
      const { db, reviews, getThrown } = opinionFixture(JSON.stringify(verdict));
      try {
        const result = await reviews.opinion(
          "demo",
          "ws/task-1",
          JSON.stringify({ task: { id: "task-1" } }),
          [],
          () => true,
        );
        expect(result).toBeUndefined();
        expect(getThrown()).toBeInstanceOf(Error);
        expect((getThrown() as Error).message).toBe("Unsafe verdict");
      } finally {
        db.close();
      }
    });
  }
});

describe("completeCodex task branch", () => {
  function insertTaskEffect(db: ReturnType<typeof openDatabase>) {
    new LoopEffects(db);
    const id = "a".repeat(64);
    const claim = "b".repeat(32);
    db.run(
      "INSERT INTO loop_effects(id,repo,kind,subject,created,attempts,state,result) VALUES(?,?,?,?,?,1,'sent',?)",
      [
        id,
        "demo",
        "review",
        "ws/task-1",
        Date.now(),
        JSON.stringify({ provider: "codex", purpose: "task", claim, started: Date.now() }),
      ],
    );
    return { id, claim };
  }

  test("accepts safe task verdict reasons", () => {
    const db = openDatabase(":memory:");
    try {
      const { id, claim } = insertTaskEffect(db);
      const review = JSON.stringify({
        verdict: "complete",
        path: "",
        reason: "Trabajo verificado correctamente.",
      });
      expect(completeCodex(db, { id, claim, review })).toBe(true);
      const stored = db
        .query<{ result: string }, [string]>("SELECT result FROM loop_effects WHERE id=?")
        .get(id);
      expect(JSON.parse(stored!.result).vote).toEqual({
        verdict: "complete",
        path: "",
        reason: "Trabajo verificado correctamente.",
      });
    } finally {
      db.close();
    }
  });

  for (const [label, reason] of unsafeCases) {
    test(`silently fails for ${label}`, () => {
      const db = openDatabase(":memory:");
      try {
        const { id, claim } = insertTaskEffect(db);
        const review = JSON.stringify({ verdict: "wait", path: "", reason });
        expect(completeCodex(db, { id, claim, review })).toBe(false);
        const stored = db
          .query<{ result: string }, [string]>("SELECT result FROM loop_effects WHERE id=?")
          .get(id);
        expect(JSON.parse(stored!.result).failed).toBe(true);
        expect(JSON.parse(stored!.result).vote).toBeUndefined();
      } finally {
        db.close();
      }
    });
  }
});

describe("selectionAnswer and parseDecision", () => {
  test("selectionAnswer accepts safe selection reasons", () => {
    const body = JSON.stringify({
      action: "start",
      choice: 1,
      reason: "La primera opción reduce duplicación sin riesgos.",
    });
    expect(selectionAnswer(body, 2)).toEqual({
      action: "start",
      choice: 1,
      reason: "La primera opción reduce duplicación sin riesgos.",
    });
  });

  test("parseDecision keeps its 500-character limit and Invalid Loop decision error", () => {
    expect(() => parseDecision({ action: "defer", choice: 0, reason: "a".repeat(501) }, 2)).toThrow(
      "Invalid Loop decision",
    );
    expect(parseDecision({ action: "defer", choice: 0, reason: "a".repeat(500) }, 2)).toEqual({
      action: "defer",
      choice: 0,
      reason: "a".repeat(500),
    });
  });

  for (const [label, reason] of unsafeCases.filter(([name]) => name !== "over 500 characters")) {
    test(`selectionAnswer rejects ${label} with Invalid selection reply`, () => {
      const body = JSON.stringify({ action: "defer", choice: 0, reason });
      expect(() => selectionAnswer(body, 2)).toThrow("Invalid selection reply");
    });
  }

  test("selectionAnswer rejects leading or trailing control characters in untrimmed reason", () => {
    const body = JSON.stringify({ action: "defer", choice: 0, reason: "\tMotivo válido\n" });
    expect(() => selectionAnswer(body, 2)).toThrow("Invalid selection reply");
  });
});

describe("projectRecovery regression branch", () => {
  function runRecovery(reason: string) {
    const db = openDatabase(":memory:");
    try {
      const effects = new LoopEffects(db);
      new LoopRegressions(db);
      const repo = "demo";
      const sha = "a".repeat(40);
      const now = 2_000_000;
      const fixCreated = now - 30 * 60_000;
      const taskUpdated = now - 20 * 60_000;
      const workspace = "ws-1";
      const task: LoopTask = {
        id: "task-1",
        title: "Task",
        goals: [],
        insights: ["insight-1"],
        assessment: "assess-1",
        pr: 12,
        state: "COMPLETED",
        updated: taskUpdated,
        outcome: "Corregido",
      };
      const board: Board = {
        workspace,
        readOnly: false,
        tasks: [task],
        activeInsights: [{ id: "insight-1" }],
      } as unknown as Board;
      const row = {
        repo,
        num: 12,
        sha,
        state: "OPEN",
        base: "develop",
        draft: false,
        conflict: false,
        rejected: false,
        scope: { status: "ok" },
      } as unknown as Row;
      const subject = workspace + "/" + task.id;
      const revision = fingerprint(row.num, row.sha);

      db.run(
        "INSERT INTO loop_effects(id,repo,kind,subject,created,attempts,state,result) VALUES(?,?,?,?,?,1,'sent',NULL)",
        [fingerprint(repo, "fix", subject, revision), repo, "fix", subject, fixCreated],
      );
      db.run(
        "INSERT INTO loop_effects(id,repo,kind,subject,created,attempts,state,result) VALUES(?,?,?,?,?,1,'sent',NULL)",
        [
          fingerprint(repo, "repair-followup", subject, "once"),
          repo,
          "repair-followup",
          subject,
          fixCreated,
        ],
      );
      db.run("INSERT INTO loop_regressions(subject,sha,data) VALUES(?,?,?)", [
        fingerprint(repo, workspace, task.id, task.assessment, task.pr),
        sha,
        JSON.stringify({ reason, head: "b".repeat(40), path: "src/app.ts" }),
      ]);

      return projectRecovery(db, effects, board, task, row, now, repo);
    } finally {
      db.close();
    }
  }

  test("returns regression recovery plan for safe reason", () => {
    const plan = runRecovery("Falta prueba de regresión para el caso límite.");
    expect(plan).toEqual({
      kind: "regression",
      reason: "Falta prueba de regresión para el caso límite.",
      revision: fingerprint(12, "a".repeat(40)),
      diagnosis: { head: "b".repeat(40), path: "src/app.ts" },
    });
  });

  test("returns undefined for empty regression reason", () => {
    expect(runRecovery("")).toBeUndefined();
  });

  for (const [label, reason] of unsafeCases) {
    test(`returns undefined for ${label}`, () => {
      expect(runRecovery(reason)).toBeUndefined();
    });
  }
});
