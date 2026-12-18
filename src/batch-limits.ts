// One planning pass inspects up to 15 candidates. Historical batches must
// remain readable even after the operator lowers the configured size.
export const maxBatchSize = 15;
export const maxSourceFiles = 30;
// Larger backends can be reviewed individually, with manual inspection.
export const maxAutoMergeLines = 1250;
export const maxBatchLines = 2500;
// Result validation reads the commit's file list in one GitHub response.
export const maxBatchFiles = 300;
