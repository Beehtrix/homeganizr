// Helpers shared by the tests (not a test file itself).
// The files API gives `additions` and `deletions` with each patch, and the check reads a patch only when its `+` and `-` lines
// equal them. A fixture that has a patch and no counts gets the counts of its patch here.
export function withCounts(f) {
  if (!f || typeof f.patch !== "string") return f;
  const lines = f.patch.split("\n").filter((l) => !l.startsWith("@@"));
  return { additions: lines.filter((l) => l.startsWith("+")).length, deletions: lines.filter((l) => l.startsWith("-")).length, ...f };
}
export const withCountsAll = (files) => files.map(withCounts);
