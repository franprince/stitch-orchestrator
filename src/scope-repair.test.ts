import { describe, expect, test } from "bun:test";
import { dashboardJsFiles, uiText } from "./ui/frame";

type ScopeRepairApi = {
  isProjectPaused: (batch: Record<string, any> | null | undefined) => boolean;
  declinedFirstScopeRepair: (batch: Record<string, any> | null | undefined) => boolean;
  scopeRepairTrack: (batch: Record<string, any>) => {
    phase: string;
    caption: string;
    branch: string;
  };
  scopeRepairVerdict: (batch: Record<string, any>) => [string, string, string, string];
};

const ACTIVE_STATES = ["awaiting", "checking", "merging", "observing", "recovering", "retryQueued"];

function loadScopeRepair(stoppedRepos: string[] = [], omitStopped = false): ScopeRepairApi {
  const stoppedFn = omitStopped ? undefined : (repo: string) => stoppedRepos.includes(repo);
  return new Function(
    "active",
    "stopped",
    `"use strict";
    ${uiText("scope-repair.js")}
    return {
      isProjectPaused,
      declinedFirstScopeRepair,
      scopeRepairTrack,
      scopeRepairVerdict,
    };`,
  )(ACTIVE_STATES, stoppedFn) as ScopeRepairApi;
}

describe("src/review/ui/scope-repair.js", () => {
  test("is registered in dashboardJsFiles ahead of batch-map.js and panel.js and stays DOM-free", () => {
    const scopeRepairIndex = dashboardJsFiles.indexOf("scope-repair.js");
    const batchMapIndex = dashboardJsFiles.indexOf("batch-map.js");
    const panelIndex = dashboardJsFiles.indexOf("panel.js");
    expect(scopeRepairIndex).toBeGreaterThanOrEqual(0);
    expect(scopeRepairIndex).toBeLessThan(batchMapIndex);
    expect(scopeRepairIndex).toBeLessThan(panelIndex);

    const source = uiText("scope-repair.js");
    expect(source).not.toMatch(/\b(document|window)\b|\b(el|div|span|icon|button)\s*\(/);
  });

  test("loading scope-repair.js does not mutate globalThis", () => {
    const exportedNames = [
      "isProjectPaused",
      "declinedFirstScopeRepair",
      "scopeRepairTrack",
      "scopeRepairVerdict",
    ] as const;
    const saved = exportedNames.map(
      (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
    );
    try {
      for (const name of exportedNames) {
        delete (globalThis as Record<string, unknown>)[name];
      }
      const keysBefore = new Set(Reflect.ownKeys(globalThis));

      const api = loadScopeRepair(["repo-a"]);
      expect(api.isProjectPaused({ repo: "repo-a", state: "awaiting" })).toBe(true);

      const keysAfter = Reflect.ownKeys(globalThis);
      expect(keysAfter.filter((key) => !keysBefore.has(key))).toEqual([]);
      for (const name of exportedNames) {
        expect(Object.hasOwn(globalThis, name)).toBe(false);
      }

      const sentinel = () => "sentinel";
      (globalThis as Record<string, unknown>).scopeRepairTrack = sentinel;
      loadScopeRepair(["repo-b"]);
      expect((globalThis as Record<string, unknown>).scopeRepairTrack).toBe(sentinel);
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) {
          Object.defineProperty(globalThis, name, descriptor);
        } else {
          delete (globalThis as Record<string, unknown>)[name];
        }
      }
    }
  });

  test("isProjectPaused checks active states, waitingOnPC, and stopped(repo)", () => {
    const api = loadScopeRepair(["repo-a"]);
    expect(api.isProjectPaused({ repo: "repo-a", state: "awaiting" })).toBe(true);
    expect(api.isProjectPaused({ repo: "repo-a", state: "waiting", waitingOnPC: true })).toBe(true);
    expect(api.isProjectPaused({ repo: "repo-a", state: "waiting" })).toBe(false);
    expect(api.isProjectPaused({ repo: "repo-b", state: "awaiting" })).toBe(false);
    expect(api.isProjectPaused(null)).toBe(false);

    const withoutStopped = loadScopeRepair(["repo-a"], true);
    expect(withoutStopped.isProjectPaused({ repo: "repo-a", state: "awaiting" })).toBe(false);
  });

  test("declinedFirstScopeRepair enforces all six conditions", () => {
    const api = loadScopeRepair();
    const base = {
      state: "waiting",
      scopeRepair: { alternative: false, publishing: false },
      reason: { code: "review_blocked" },
    };
    expect(api.declinedFirstScopeRepair(base)).toBe(true);
    expect(
      api.declinedFirstScopeRepair({
        state: "waiting",
        scopeRepair: {},
        message: "Claude bloqueó el lote durante la revisión.",
      }),
    ).toBe(true);
    expect(api.declinedFirstScopeRepair({ ...base, scopeRepair: { alternative: true } })).toBe(
      false,
    );
    expect(api.declinedFirstScopeRepair({ ...base, scopeRepair: { publishing: true } })).toBe(
      false,
    );
    expect(api.declinedFirstScopeRepair({ ...base, state: "hold" })).toBe(false);
    expect(api.declinedFirstScopeRepair({ ...base, pr: 99 })).toBe(false);
    expect(api.declinedFirstScopeRepair({ ...base, reason: { code: "empty_result" } })).toBe(false);
    expect(api.declinedFirstScopeRepair({ ...base, scopeRepair: null })).toBe(false);
  });

  test("scopeRepairTrack computes phase, caption, and branch fallback across all states", () => {
    const pausedApi = loadScopeRepair(["repo-a"]);
    expect(
      pausedApi.scopeRepairTrack({
        repo: "repo-a",
        state: "awaiting",
        scopeRepair: { branch: "feat/x" },
      }),
    ).toEqual({ phase: "stopped", caption: "En pausa", branch: "feat/x" });

    const api = loadScopeRepair();
    expect(
      api.scopeRepairTrack({
        repo: "repo-a",
        state: "superseded",
        scopeRepair: { published: true, branch: "feat/a" },
      }),
    ).toEqual({ phase: "complete", caption: "Publicada", branch: "feat/a" });

    expect(
      api.scopeRepairTrack({
        repo: "repo-a",
        state: "superseded",
        originalBranch: "feat/orig",
        scopeRepair: { published: false },
      }),
    ).toEqual({ phase: "replaced", caption: "Reemplazada", branch: "feat/orig" });

    expect(
      api.scopeRepairTrack({
        repo: "repo-a",
        state: "awaiting",
        scopeRepair: { publishing: true },
      }),
    ).toEqual({ phase: "current", caption: "Publicando", branch: "Rama del PR" });

    expect(
      api.scopeRepairTrack({
        repo: "repo-a",
        state: "waiting",
        scopeRepair: {},
      }),
    ).toEqual({ phase: "stopped", caption: "Detenida", branch: "Rama del PR" });

    expect(
      api.scopeRepairTrack({
        repo: "repo-a",
        state: "hold",
        scopeRepair: {},
      }),
    ).toEqual({ phase: "stopped", caption: "En pausa", branch: "Rama del PR" });

    expect(
      api.scopeRepairTrack({
        repo: "repo-a",
        state: "recovering",
        scopeRepair: {},
      }),
    ).toEqual({ phase: "waiting", caption: "En cola", branch: "Rama del PR" });

    expect(
      api.scopeRepairTrack({
        repo: "repo-a",
        state: "awaiting",
        scopeRepair: {},
      }),
    ).toEqual({ phase: "waiting", caption: "Pendiente", branch: "Rama del PR" });
  });

  test("scopeRepairVerdict returns exact tuple for every scope-repair state", () => {
    const pausedApi = loadScopeRepair(["repo-a"]);
    expect(
      pausedApi.scopeRepairVerdict({
        repo: "repo-a",
        state: "awaiting",
        scopeRepair: {},
      }),
    ).toEqual([
      "En pausa",
      "orange",
      "pause",
      "Corrección de alcance en pausa hasta que se reanude el proyecto.",
    ]);

    const api = loadScopeRepair();
    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "superseded",
        scopeRepair: { published: true },
      }),
    ).toEqual([
      "Corrección",
      "green",
      "check",
      "Corrección publicada en la rama del PR de origen.",
    ]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "superseded",
        scopeRepair: { published: false },
      }),
    ).toEqual([
      "Reemplazado",
      "muted",
      "reject",
      "Este intento de corrección de alcance fue reemplazado y ya no está vigente.",
    ]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "hold",
        scopeRepair: {},
      }),
    ).toEqual(["En pausa", "orange", "pause", "Corrección de alcance en pausa."]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "waiting",
        scopeRepair: {},
        reason: { code: "review_blocked" },
      }),
    ).toEqual([
      "Detenido",
      "orange",
      "pause",
      "Opus rechazó el primer intento. Puede evaluarse una única alternativa.",
    ]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "waiting",
        scopeRepair: { alternative: true },
      }),
    ).toEqual(["Detenido", "orange", "pause", "Corrección de alcance detenida."]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "recovering",
        scopeRepair: {},
      }),
    ).toEqual([
      "En recuperación",
      "blue",
      "refresh",
      "Llegó un nuevo commit en el PR. La recuperación está en cola para reevaluarlo.",
    ]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "awaiting",
        scopeRepair: { publishing: true },
      }),
    ).toEqual([
      "Publicando",
      "blue",
      "clock",
      "Confirmando publicación en la rama del PR de origen.",
    ]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "awaiting",
        scopeRepair: { alternative: true },
      }),
    ).toEqual(["Alternativa", "purple", "refresh", "Opus busca una alternativa independiente."]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "awaiting",
        scopeRepair: {},
      }),
    ).toEqual(["Corrección", "purple", "refresh", "Opus prepara una corrección aislada."]);

    expect(
      api.scopeRepairVerdict({
        repo: "repo-a",
        state: "discarded",
        scopeRepair: {},
      }),
    ).toEqual(["Sin actividad", "muted", "clock", "Intento de corrección de alcance inactivo."]);
  });
});
