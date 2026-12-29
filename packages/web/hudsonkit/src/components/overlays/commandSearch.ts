/** Match literal words in any order, including words in a tab's detail. */
export function matchesCommandQuery(label: string, query: string): boolean {
  const text = label.toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every((word) => text.includes(word));
}

export function moveCommandSelection(count: number, index: number, delta: number): number {
  return count === 0 ? 0 : (index + delta + count) % count;
}
