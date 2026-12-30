// One planning pass inspects up to 15 candidates. Historical batches must
// remain readable even after the operator lowers the configured size.
export const maxBatchSize = 15;
export const groupedSourceFiles = 30;
export const filePageSize = 100;
// Larger backends can be reviewed individually, with manual inspection.
export const maxAutoMergeLines = 1250;
// Aggregate budget for combining multiple PRs, including the result commit.
export const maxBatchLines = 2500;
// Result validation reads the commit's file list in one GitHub response.
export const maxBatchFiles = 300;
// A compare response with 300 files may have been truncated by GitHub.
export const maxSourceFiles = maxBatchFiles - 1;
// Shared cap for concurrent GitHub inspection and hold reconciliation calls.
export const inspectConcurrency = 5;
// Cap for concurrent local CLI review subprocesses per batch.
export const localReviewConcurrency = 3;
