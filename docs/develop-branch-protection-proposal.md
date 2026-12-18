# Propuesta administrativa: `develop` como rama predeterminada y ruleset de protección

Este documento describe los pasos administrativos propuestos para alinear la configuración de GitHub de `franprince/stitch-orchestrator` con su rama activa de despliegue (`develop`) y protegerla frente a pushes directos, force-pushes y borrados accidentales.

> **Importante:** estos pasos son una propuesta para ser ejecutada por el propietario del repositorio **fuera del VPS**, desde GitHub Web o una sesión local autenticada de `gh` con permisos de administración. **No** otorgar permisos `Administration` ni `Workflows` al token fine-grained de producción usado por `stitch-worker`.

## Guardrails y alcance

- **Sin auto-merge en el orquestador:** no habilitar auto-merge en `franprince/stitch-orchestrator`.
- **Sin cambios de infraestructura en Dokploy:** mantener `Auto deploy` apagado en `stitch-worker`, la rama configurada en `develop`, las variables de entorno existentes y el volumen `/var/lib/stitch`.
- **Sin `required_status_checks` prematuros:** actualmente `franprince/stitch-orchestrator` no cuenta con workflows en `.github/workflows/`. No agregar ningún check requerido en el ruleset antes de que exista un workflow activo que reporte sobre eventos `pull_request`, ya que un check inexistente bloquearía el merge de todos los PRs.
- **Fuera de alcance:** no crear un pipeline de dos ramas (`develop` → `main`) para el propio orquestador.

---

## Paso 1: Cambiar la rama predeterminada a `develop`

Actualmente GitHub reporta `default_branch` como `codex/stitch-queue`, que está desactualizada respecto a `develop`.

### Opción A: GitHub Web

1. Abrir **Settings → General → Default branch** en `franprince/stitch-orchestrator`.
2. Cambiar la rama predeterminada de `codex/stitch-queue` a `develop` y confirmar.

### Opción B: CLI local autenticada (`gh`)

```sh
gh api -X PATCH repos/franprince/stitch-orchestrator \
  -f default_branch=develop
```

---

## Paso 2: Verificar dependencias y retirar `codex/stitch-queue`

Antes de eliminar o archivar `codex/stitch-queue`, confirmar que no existan PRs abiertos, configuraciones de Dokploy ni scripts que apunten a esa rama:

```sh
# 1. Confirmar que no haya PRs abiertos cuya base o head sea codex/stitch-queue
gh pr list -R franprince/stitch-orchestrator --state open --json number,title,baseRefName,headRefName

# 2. Confirmar en Dokploy que stitch-worker despliega desde develop (no desde codex/stitch-queue)
# 3. Confirmar ausencia de referencias en el repo
git grep "codex/stitch-queue" || true
```

Una vez confirmado que no hay dependencias activas, eliminar la rama remota (o archivarla como tag de solo lectura si se desea conservar la referencia histórica):

```sh
# Opcional: crear tag de archivo antes de borrar
# git tag archive/codex-stitch-queue origin/codex/stitch-queue
# git push origin archive/codex-stitch-queue

# Eliminar la rama remota obsoleta
gh api -X DELETE repos/franprince/stitch-orchestrator/git/refs/heads/codex/stitch-queue
```

---

## Paso 3: Crear el Repository Ruleset activo sobre `~DEFAULT_BRANCH` (`develop`)

Crear un ruleset activo dirigido a `~DEFAULT_BRANCH` (`develop`) que:

1. Exija pull request antes de integrar cambios (`pull_request`).
2. Bloquee force-pushes (`non_fast_forward`).
3. Bloquee el borrado de la rama (`deletion`).
4. **Mantenga deshabilitados los `required_status_checks`** hasta que exista CI en `.github/workflows/`.

> Nota sobre `required_approving_review_count`: en un repositorio con un único mantenedor (`franprince`), usar `0` impide pushes directos y fuerza el flujo por pull request sin generar un bloqueo de auto-aprobación; puede subirse a `1` si hay un segundo revisor disponible.

### Opción A: GitHub Web

1. Abrir **Settings → Rules → Rulesets → New ruleset → New branch ruleset**.
2. Configurar:
   - **Ruleset Name:** `Protect develop`
   - **Enforcement status:** `Active`
   - **Target branches:** `Include default branch` (`~DEFAULT_BRANCH`)
   - **Branch rules:**
     - [x] Restrict deletions
     - [x] Block force pushes
     - [x] Require a pull request before merging (Required approvals: `0`, o `1` si aplica)
     - [ ] Require status checks to pass _(dejar desactivado hasta contar con `.github/workflows/`)_
3. Guardar el ruleset.

### Opción B: CLI local autenticada (`gh`)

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
    }
  ]
}
EOF
```

---

## Paso 4: Seguimiento futuro cuando exista CI en `.github/workflows/`

Una vez que se incorpore un workflow de GitHub Actions en `.github/workflows/` que se ejecute en eventos `pull_request` hacia `develop` y reporte su estado con éxito:

1. Editar el ruleset `Protect develop` en GitHub (**Settings → Rules → Rulesets**).
2. Activar **Require status checks to pass** y agregar el nombre exacto del job de CI (por ejemplo `Verify`).

---

## Lista de verificación post-aplicación

Ejecutar las siguientes comprobaciones desde la sesión local autenticada de `gh` para confirmar los criterios de aceptación:

```sh
# 1. default_branch debe ser "develop"
gh api repos/franprince/stitch-orchestrator --jq '.default_branch'

# 2. Debe existir un ruleset activo sobre ~DEFAULT_BRANCH con pull_request, non_fast_forward y deletion
gh api repos/franprince/stitch-orchestrator/rulesets --jq '.[] | {name, enforcement, target}'

# 3. Confirmar que codex/stitch-queue ya no figure entre las ramas activas
gh api repos/franprince/stitch-orchestrator/branches --jq '.[].name'
```

Adicionalmente, verificar que un intento de push directo o force-push a `develop` sea rechazado por GitHub a nivel de servidor, y que el despliegue manual en Dokploy siga funcionando desde `develop` con `Auto deploy` desactivado.
