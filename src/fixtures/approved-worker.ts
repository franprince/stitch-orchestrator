import { Worker } from "../worker";

// These suites exercise scheduling, CI and reviewers after scope approval.
// The real gate, including the worker boundary, is covered by the scope tests.
export class ApprovedWorker extends Worker {
  // Default to no credentials. Worker itself falls back to process.env.
  constructor(...[q, client, request, env = {}, ...rest]: ConstructorParameters<typeof Worker>) {
    super(q, client, request, env, ...rest);
  }
  protected override scope() {
    return "allow" as const;
  }
}
