import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ApiResponse, ListParams } from '@redshift-console/api-client';
import { ResourceSelector } from '@redshift-console/ui';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { fetchAllPages, usePagedResource } from './usePagedResource';

// An inventory larger than the selector page size (100), served through opaque cursors.
const INVENTORY = Array.from({ length: 250 }, (_, i) => ({ name: `wg-${String(i).padStart(3, '0')}` }));

function server(params: ListParams): Promise<ApiResponse<{ name: string }[]>> {
  const filtered = params.search ? INVENTORY.filter((x) => x.name.includes(params.search!)) : INVENTORY;
  const start = params.cursor ? Number(params.cursor) : 0;
  const limit = params.limit ?? 25;
  const next = start + limit < filtered.length ? String(start + limit) : undefined;
  return Promise.resolve({ data: filtered.slice(start, start + limit), meta: { requestId: 'r', timestamp: 't', nextCursor: next } });
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

describe('usePagedResource', () => {
  it('loads every page through cursors instead of truncating at the first page', async () => {
    const fetchPage = vi.fn((params: ListParams) => server(params));
    const { result } = renderHook(() => usePagedResource(['wg'], (p) => fetchPage(p), { enabled: true, debounceMs: 0 }), { wrapper });
    await waitFor(() => expect(result.current.items).toHaveLength(100));
    expect(result.current.hasMore).toBe(true);
    act(() => result.current.pagination.onLoadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(200));
    act(() => result.current.pagination.onLoadMore());
    await waitFor(() => expect(result.current.items).toHaveLength(250));
    expect(result.current.hasMore).toBe(false);
    expect(result.current.items.at(-1)).toEqual({ name: 'wg-249' });
    expect(fetchPage.mock.calls.map(([p]) => p.cursor)).toEqual([undefined, '100', '200']);
  });

  it('sends filter text to the server so items beyond loaded pages are selectable', async () => {
    const fetchPage = vi.fn((params: ListParams) => server(params));
    const { result } = renderHook(() => usePagedResource(['wg-search'], (p) => fetchPage(p), { enabled: true, debounceMs: 0 }), { wrapper });
    await waitFor(() => expect(result.current.items).toHaveLength(100));
    act(() => result.current.pagination.onFilterChange!('wg-24'));
    await waitFor(() => expect(result.current.items.map((x) => x.name)).toContain('wg-249'));
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'wg-24', cursor: undefined }));
  });
});

describe('fetchAllPages', () => {
  it('follows nextCursor until the inventory is complete', async () => {
    const res = await fetchAllPages((p) => server(p));
    expect(res.data).toHaveLength(250);
    expect(res.meta.nextCursor).toBeUndefined();
  });
});

describe('ResourceSelector pagination', () => {
  it('keeps out-of-page selections visible and forwards filter text for server-side search', async () => {
    const onLoadMore = vi.fn();
    const onFilterChange = vi.fn();
    const { container } = render(
      <ResourceSelector
        label="Workgroup"
        options={INVENTORY.slice(0, 100).map((x) => ({ value: x.name, label: x.name }))}
        value="wg-249"
        onChange={() => undefined}
        pagination={{ hasMore: true, onLoadMore, onFilterChange }}
      />,
    );
    const select = createWrapper(container).findSelect()!;
    // A selected value outside the loaded pages stays visible.
    expect(select.findTrigger().getElement().textContent).toContain('wg-249');
    select.openDropdown();
    // Opening requests the first page; typing filters on the server (manual filtering).
    expect(onFilterChange).toHaveBeenCalledWith('');
    select.findFilteringInput()!.setInputValue('wg-24');
    await waitFor(() => expect(onFilterChange).toHaveBeenLastCalledWith('wg-24'));
  });
});
