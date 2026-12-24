/** `$1.2345` → "$1.23"; sub-dollar keeps more precision ("$0.084") since agent
 *  runs are often a few cents. */
export function formatUsd(n: number): string {
  return `$${n.toFixed(n < 1 ? 3 : 2)}`;
}
