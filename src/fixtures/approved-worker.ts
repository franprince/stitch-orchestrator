import { Worker } from "../worker";

// These suites exercise scheduling, CI and reviewers after scope approval.
// The real gate, including the worker boundary, is covered by astra-scope.test.ts.
export class ApprovedWorker extends Worker {
  protected override scope() {
    return "allow" as const;
  }
}
