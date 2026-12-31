export function checkRun(name = "Verify", conclusion = "SUCCESS", file = "ci.yml") {
  return {
    __typename: "CheckRun",
    name,
    status: "COMPLETED",
    conclusion,
    checkSuite: {
      workflowRun: { event: "pull_request", file: { path: ".github/workflows/" + file } },
    },
  };
}

export function rollup(state = "SUCCESS", nodes: unknown[] = [checkRun()]) {
  return { state, contexts: { totalCount: nodes.length, nodes } };
}

export function commitsWithRollup(oid: string, statusCheckRollup: unknown) {
  return { totalCount: 1, nodes: [{ commit: { oid, statusCheckRollup } }] };
}
