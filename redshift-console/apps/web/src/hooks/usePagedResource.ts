import { useCallback, useEffect, useMemo, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import type { ApiResponse, ListParams } from '@redshift-console/api-client';
import type { ResourceSelectorPagination } from '@redshift-console/ui';

export const SELECTOR_PAGE_SIZE = 100;

export interface PagedResource<T> {
  items: T[];
  isLoading: boolean;
  error: unknown;
  hasMore: boolean;
  /** Props for ResourceSelector: incremental loading plus server-side search. */
  pagination: ResourceSelectorPagination;
}

/**
 * Cursor-aware resource loading for selectors. Pages are requested from the API with the opaque
 * `nextCursor` as the user scrolls to the end of the option list, and typed filter text is sent to
 * the server (`search`) so resources beyond the loaded pages remain selectable.
 */
export function usePagedResource<T>(
  queryKey: readonly unknown[],
  fetchPage: (params: ListParams, signal: AbortSignal) => Promise<ApiResponse<T[]>>,
  options: { enabled: boolean; pageSize?: number; debounceMs?: number },
): PagedResource<T> {
  const pageSize = options.pageSize ?? SELECTOR_PAGE_SIZE;
  const [filterText, setFilterText] = useState('');
  const [search, setSearch] = useState('');

  useEffect(() => {
    const t = setTimeout(() => setSearch(filterText.trim()), options.debounceMs ?? 300);
    return () => clearTimeout(t);
  }, [filterText, options.debounceMs]);

  const query = useInfiniteQuery({
    queryKey: [...queryKey, 'paged', pageSize, search],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchPage({ limit: pageSize, cursor: pageParam, search: search || undefined }, signal),
    getNextPageParam: (last) => last.meta.nextCursor || undefined,
    enabled: options.enabled,
  });

  const items = useMemo(() => query.data?.pages.flatMap((p) => p.data) ?? [], [query.data]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;

  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  return {
    items,
    isLoading: query.isLoading,
    error: query.error,
    hasMore: Boolean(hasNextPage),
    pagination: {
      hasMore: Boolean(hasNextPage),
      loadingMore: isFetchingNextPage || (query.isFetching && !query.isFetchingNextPage && items.length > 0),
      onLoadMore: loadMore,
      onFilterChange: setFilterText,
    },
  };
}

/** Upper bound for eagerly loaded inventories (matches the API's in-memory inventory limit). */
export const MAX_EAGER_ITEMS = 5000;

/**
 * Follows `nextCursor` until every page is loaded (bounded by MAX_EAGER_ITEMS). Used where a
 * component needs the complete inventory as an array (e.g. the provisioning wizard), so that
 * resources beyond the first page are never silently dropped.
 */
export async function fetchAllPages<T>(
  fetchPage: (params: ListParams) => Promise<ApiResponse<T[]>>,
  pageSize = SELECTOR_PAGE_SIZE,
): Promise<ApiResponse<T[]>> {
  const items: T[] = [];
  let cursor: string | undefined;
  let last: ApiResponse<T[]>;
  do {
    last = await fetchPage({ limit: pageSize, cursor });
    items.push(...last.data);
    cursor = last.meta.nextCursor || undefined;
  } while (cursor && items.length < MAX_EAGER_ITEMS);
  return { ...last, data: items, meta: { ...last.meta, nextCursor: cursor } };
}
