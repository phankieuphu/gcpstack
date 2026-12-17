import { useCallback, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { AwsScope, ListParams } from '@redshift-console/api-client';

/**
 * Every AWS resource cache key includes account, region, and user identity
 * to guarantee strict cross-account and authorization isolation.
 */
export function awsQueryKey(
  scope: AwsScope | undefined,
  userId: string | undefined,
  resource: string,
  params?: unknown,
): readonly unknown[] {
  return [
    'aws',
    scope?.accountId ?? 'no-account',
    scope?.region ?? 'no-region',
    userId ?? 'anon',
    resource,
    params ?? null,
  ] as const;
}

export function useTableUrlParams(defaultSort = 'name', defaultLimit = 25) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [cursorHistory, setCursorHistory] = useState<Array<string | undefined>>([]);

  const search = searchParams.get('search') ?? '';
  const status = searchParams.get('status') ?? '';
  const sort = searchParams.get('sort') ?? defaultSort;
  const order = (searchParams.get('order') === 'desc' ? 'desc' : 'asc') as 'asc' | 'desc';
  const cursor = searchParams.get('cursor') ?? undefined;

  const updateParam = useCallback(
    (updates: Record<string, string | undefined>, resetPagination = true) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(updates)) {
          if (v) next.set(k, v);
          else next.delete(k);
        }
        if (resetPagination) {
          next.delete('cursor');
        }
        return next;
      });
      if (resetPagination) {
        setCursorHistory([]);
      }
    },
    [setSearchParams],
  );

  const setSearch = useCallback(
    (value: string) => updateParam({ search: value || undefined }),
    [updateParam],
  );

  const setStatus = useCallback(
    (value: string) => updateParam({ status: value || undefined }),
    [updateParam],
  );

  const setSort = useCallback(
    (field: string, descending: boolean) =>
      updateParam({ sort: field, order: descending ? 'desc' : 'asc' }),
    [updateParam],
  );

  const goToNextPage = useCallback(
    (nextCursor?: string) => {
      if (!nextCursor) return;
      setCursorHistory((prev) => [...prev, cursor]);
      updateParam({ cursor: nextCursor }, false);
    },
    [cursor, updateParam],
  );

  const goToPreviousPage = useCallback(() => {
    setCursorHistory((prev) => {
      if (prev.length === 0) return prev;
      const previousCursor = prev[prev.length - 1];
      updateParam({ cursor: previousCursor }, false);
      return prev.slice(0, -1);
    });
  }, [updateParam]);

  const listParams: ListParams = {
    limit: defaultLimit,
    cursor,
    search: search || undefined,
    status: status || undefined,
    sort: sort || undefined,
    order,
  };

  return {
    listParams,
    search,
    status,
    sort,
    sortDescending: order === 'desc',
    hasPreviousPage: cursorHistory.length > 0,
    setSearch,
    setStatus,
    setSort,
    goToNextPage,
    goToPreviousPage,
  };
}
