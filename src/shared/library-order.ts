/** Browse order for sites and databases. Missing legacy timestamps sort last. */
export function newestFirst<T extends { created_hlc: string | null; id: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    const left = a.created_hlc ?? "";
    const right = b.created_hlc ?? "";
    if (left !== right) return left > right ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id > b.id ? -1 : 1;
  });
}
