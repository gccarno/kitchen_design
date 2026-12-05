/**
 * Line up two sequences, keeping their order: the longest common subsequence
 * (by `same`) is paired, everything else is reported as only in one of them.
 * Used to compare what two readings say is along a wall. Pure.
 */

/** Pairs in order; [i, null] = only in a, [null, j] = only in b. On ties, what is only in `a` comes first. */
export function alignSequences<A, B>(a: readonly A[], b: readonly B[], same: (x: A, y: B) => boolean): Array<[number | null, number | null]> {
  const n = a.length;
  const m = b.length;
  // lcs[i][j]: length of the longest common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = same(a[i], b[j]) ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: Array<[number | null, number | null]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (same(a[i], b[j]) && lcs[i][j] === lcs[i + 1][j + 1] + 1) out.push([i++, j++]);
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push([i++, null]);
    else out.push([null, j++]);
  }
  while (i < n) out.push([i++, null]);
  while (j < m) out.push([null, j++]);
  return out;
}
