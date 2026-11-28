// Cleaning of untrusted text: network names broadcast by strangers, and AI-written explanations.

const CONTROL = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu; // control, invisible formatting, private-use, unassigned characters

/** A neighbour's network name: anyone nearby chooses it, so treat it as hostile. */
export function cleanSsid(s) {
  const t = String(s ?? '').replace(CONTROL, '').replace(/\s+/g, ' ').trim();
  return (t || '(hidden)').slice(0, 32); // SSIDs are at most 32 bytes
}

/** Free text shown to the user (reasons, summaries): no links, no mentions, no control characters, bounded length. */
export function cleanText(s, max = 800) {
  let t = String(s ?? '').replace(CONTROL, (c) => (c === '\n' ? '\n' : ''));
  t = t.replace(/\b(?:https?|ftp):\/\/\S+/gi, '[link removed]').replace(/\bwww\.\S+/gi, '[link removed]');
  t = t.replace(/@(everyone|here)/gi, '@​$1').replace(/<[@#][!&]?\d+>/g, '[mention removed]');
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}
