# PC fallback for existing PR workflows

Fran authorized implementation, merge, deployment and verification across the managed registry including new imports. Keep private billing recovery on the PC and preserve GitHub as the first runner. Use existing PR jobs and required checks. Preserve manual production publication and existing review and API budgets. No arbitrary account scans or execution of a checkout on the host.

1. Discover compatible Ubuntu workflows on develop, preserving names, steps, conditions, dependencies and deployment jobs. Adapt only the PR trigger and runner selection through a verified setup PR. Exclude privileged or ambiguous configurations.
2. Admit only approved same-repository work from the active registry. Bind each billing refusal and retry to the PR, workflow, commits, attempt and exact jobs. Reserve once for all workflows. Exclude forks, public execution, stale commits and altered workflow definitions.
3. Require actual fresh checks in every workflow. Keep real failures on the existing diagnosis path. Support new imports without additional configuration, keep the standard template and release routes, and document unsupported cases.

## Spec refinement

Declined as requested.
