# Propuesta administrativa: `develop` como rama predeterminada y ruleset de protección

Este documento describe el procedimiento ejecutable por el propietario para alinear la configuración de GitHub de `franprince/stitch-orchestrator` con su rama activa de despliegue (`develop`) y protegerla frente a pushes directos, force-pushes, borrados accidentales y merges sin CI en verde.

> **Importante:** estos pasos deben ejecutarse **fuera del VPS**, desde una sesión local autenticada de `gh` o desde GitHub Web con credenciales del propietario. **No** otorgar permisos `Administration` ni `Workflows` al token fine-grained de producción usado por `stitch-worker`.

## Guardrails y alcance

- **Sin auto-merge en el orquestador:** no habilitar auto-merge en `franprince/stitch-orchestrator`.
- **Sin cambios de infraestructura en Dokploy:** mantener `Auto deploy` apagado en `stitch-worker`, la rama configurada en `develop`, las variables de entorno existentes y el volumen `/var/lib/stitch`.
- **Checks de PR activos y exclusión explícita de publish:**
  - `.github/workflows/ci.yml` ejecuta el check **`Verify`** en `pull_request` y `push` hacia `develop`.
  - `.github/workflows/container-release.yml` ejecuta el check **`Build and smoke test container`** en `pull_request` y `push` hacia `develop`.
  - Ambos checks deben ser obligatorios en `required_status_checks` con `strict_required_status_checks_policy: true`.
  - **Nunca incluir `Publish attested GHCR image`** en `required_status_checks`: ese job tiene condición `github.event_name == 'push' && github.ref == 'refs/heads/develop'` y requerirlo bloquearía todos los pull requests.
- **Fuera de alcance:** no crear un pipeline de dos ramas (`develop` → `main`) para el propio orquestador.

---

## Opción recomendada: CLI local idempotente (`bun run protect:develop`)

El repositorio incluye `tools/protect-develop.ts` (expuesto como `bun run protect:develop`), que valida `.github/workflows/ci.yml` y `.github/workflows/container-release.yml`, audita el estado real en GitHub mediante `gh api` local y converge la configuración de forma idempotente.

```sh
# 1. Modo auditoría / dry-run (por defecto, solo lectura; no modifica GitHub)
#    Sale con código 0 si todo coincide y con 1 si detecta brechas o drift.
bun run protect:develop

# 2. Aplicar cambios (default_branch=develop + crear/actualizar ruleset "Protect develop")
bun run protect:develop -- --apply

# 3. Opcional: retirar también la rama obsoleta codex/stitch-queue
#    Solo borra tras confirmar 0 PRs abiertos, 0 commits adelantados respecto a develop
#    y 0 referencias activas en código/workflows.
bun run protect:develop -- --apply --delete-legacy-branch

# 4. Opcional: exigir aprobaciones si se incorpora un segundo revisor (por defecto: 0)
bun run protect:develop -- --apply --required-approvals 1
```

---

## Respaldo manual: GitHub Web o `gh api` paso a paso

### Paso 1: Cambiar la rama predeterminada a `develop`

#### Opción A: GitHub Web

1. Abrir **Settings → General → Default branch** en `franprince/stitch-orchestrator`.
2. Cambiar la rama predeterminada de `codex/stitch-queue` a `develop` y confirmar.

#### Opción B: CLI local autenticada (`gh`)

```sh
gh api -X PATCH repos/franprince/stitch-orchestrator \
  -f default_branch=develop
```

---

### Paso 2: Verificar dependencias y retirar `codex/stitch-queue`

Antes de eliminar o archivar `codex/stitch-queue`, confirmar que no existan PRs abiertos, commits adelantados respecto a `develop`, configuraciones de Dokploy ni scripts activos que apunten a esa rama:

```sh
# 1. Confirmar que no haya PRs abiertos cuya base o head sea codex/stitch-queue
gh pr list -R franprince/stitch-orchestrator --state open --json number,title,baseRefName,headRefName

# 2. Confirmar que codex/stitch-queue tenga 0 commits adelantados respecto a develop
gh api repos/franprince/stitch-orchestrator/compare/develop...codex/stitch-queue --jq '{ahead_by, behind_by}'

# 3. Confirmar en Dokploy que stitch-worker despliega desde develop (no desde codex/stitch-queue)
# 4. Revisar referencias locales
git grep "codex/stitch-queue" || true
```

Una vez confirmado que no hay dependencias activas ni commits sin integrar, eliminar la rama remota (o archivarla como tag de solo lectura si se desea conservar la referencia histórica):

```sh
# Opcional: crear tag de archivo antes de borrar
# git tag archive/codex-stitch-queue origin/codex/stitch-queue
# git push origin archive/codex-stitch-queue

# Eliminar la rama remota obsoleta
gh api -X DELETE repos/franprince/stitch-orchestrator/git/refs/heads/codex/stitch-queue
```

---

### Paso 3: Crear o actualizar el Repository Ruleset activo sobre `~DEFAULT_BRANCH` (`develop`)

Si el ruleset existente incluye condiciones, permisos de excepción o parámetros diferentes, la herramienta interrumpe la aplicación antes de modificar GitHub. Revisá las diferencias y conservá las protecciones adicionales. La actualización automática solo agrega reglas faltantes cuando coinciden las existentes.

Configurar un ruleset activo dirigido a `~DEFAULT_BRANCH` (`develop`) que:

1. Exija pull request antes de integrar cambios (`pull_request`).
2. Bloquee force-pushes (`non_fast_forward`).
3. Bloquee el borrado de la rama (`deletion`).
4. Exija los checks de PR **`Verify`** y **`Build and smoke test container`** con `strict_required_status_checks_policy: true`, **sin incluir `Publish attested GHCR image`**.

> Nota sobre `required_approving_review_count`: en un repositorio con un único mantenedor (`franprince`), usar `0` impide pushes directos y fuerza el flujo por pull request sin generar un bloqueo de auto-aprobación; puede subirse a `1` (o pasarse con `--required-approvals 1`) si hay un segundo revisor disponible.

#### Opción A: GitHub Web

1. Abrir **Settings → Rules → Rulesets → New ruleset → New branch ruleset** (o editar `Protect develop` si ya existe).
2. Configurar:
   - **Ruleset Name:** `Protect develop`
   - **Enforcement status:** `Active`
   - **Target branches:** `Include default branch` (`~DEFAULT_BRANCH`)
   - **Branch rules:**
     - [x] Restrict deletions
     - [x] Block force pushes
     - [x] Require a pull request before merging (Required approvals: `0`, o `1` si aplica)
     - [x] Require status checks to pass:
       - [x] Require branches to be up to date before merging (`strict_required_status_checks_policy: true`)
       - Checks requeridos: `Verify` y `Build and smoke test container`
       - **No agregar** `Publish attested GHCR image` (solo corre en `push` a `develop`)
3. Guardar el ruleset.

#### Opción B: CLI local autenticada (`gh`)

```sh
gh api -X POST repos/franprince/stitch-orchestrator/rulesets --input - <<'EOF'
{
  "name": "Protect develop",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": {
      "include": ["~DEFAULT_BRANCH"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "deletion"
    },
    {
      "type": "non_fast_forward"
    },
    {
      "type": "pull_request",
      "parameters": {
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_approving_review_count": 0,
        "required_review_thread_resolution": false
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": true,
        "required_status_checks": [
          { "context": "Verify" },
          { "context": "Build and smoke test container" }
        ]
      }
    }
  ]
}
EOF
```

---

## Lista de verificación post-aplicación

Ejecutar las siguientes comprobaciones desde la sesión local autenticada de `gh` para confirmar los criterios de aceptación y detectar cualquier drift futuro:

```sh
# 1. Auditoría integral de workflows + configuración viva en GitHub (debe salir con código 0)
bun run protect:develop

# 2. default_branch debe ser "develop"
gh api repos/franprince/stitch-orchestrator --jq '.default_branch'

# 3. Reglas efectivas sobre develop: deletion, non_fast_forward, pull_request y required_status_checks
gh api repos/franprince/stitch-orchestrator/rules/branches/develop

# 4. Confirmar que codex/stitch-queue ya no figure entre las ramas activas (si se retiró)
gh api repos/franprince/stitch-orchestrator/branches --jq '.[].name'
```

Adicionalmente, verificar que un intento de push directo o force-push a `develop` sea rechazado por GitHub a nivel de servidor, y que el despliegue manual en Dokploy siga funcionando desde `develop` con `Auto deploy` desactivado.
