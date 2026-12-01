/** Runner and report censuses. PQ-000 is the separate prerequisite login recorded ahead of the native PQ cases. */
export const IQ_CASE_COUNT = 36;
export const IQ_CASE_IDS: readonly string[] = Array.from({ length: IQ_CASE_COUNT }, (_, index) => `IQ-${String(index + 1).padStart(3, '0')}`);
export const PQ_CASE_IDS: readonly string[] = Array.from({ length: 40 }, (_, index) => `PQ-${String(index + 1).padStart(3, '0')}`);
