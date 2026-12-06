// When does a radio count as congested? Shared by the rule engine and the "bad days" count.
export const CONGESTION = {
  interference: 25, // % of airtime used by others
  cu_total: 55, // % of airtime busy in total
  retry_pct: 15, // % of frames resent
};

export function isCongested(s) {
  return (s.interference ?? 0) >= CONGESTION.interference
    || (s.cu_total ?? 0) >= CONGESTION.cu_total
    || (s.retry_pct ?? 0) >= CONGESTION.retry_pct;
}

// A day only counts if there are enough samples to judge it (60 = one hour of data at the default poll rate)
export const MIN_SAMPLES_PER_DAY = 60;
