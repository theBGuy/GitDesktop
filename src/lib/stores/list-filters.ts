import {
  type ListFilterKey,
  type ListFilters,
  useUiStore,
} from "@/lib/stores/ui";

/** One list filter of the open repository tab, with a setter stamped for `repoPath`: a
 *  write made while another repository is live sets nothing. Selects the one value, so a
 *  change re-renders only what reads that key. */
export function useListFilter<K extends ListFilterKey>(
  repoPath: string,
  key: K,
): [ListFilters[K], (value: ListFilters[K]) => void] {
  const value = useUiStore((s) => s.listFilters[key]);
  const setListFilter = useUiStore((s) => s.setListFilter);
  return [value, (next) => setListFilter(repoPath, key, next)];
}
