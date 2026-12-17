import { describe, expect, it } from 'vitest';
import { catalogPathFor } from './QueryEditorPage';

describe('catalogPathFor', () => {
  it('maps backend catalog node ids to the next-level catalog request', () => {
    expect(catalogPathFor({ id: 'db:warehouse', name: 'warehouse', type: 'DATABASE' })).toEqual({
      database: 'warehouse',
    });
    expect(
      catalogPathFor({ id: 'schema:warehouse.public', name: 'public', type: 'SCHEMA' }),
    ).toEqual({ database: 'warehouse', schema: 'public' });
    expect(
      catalogPathFor({ id: 'table:warehouse.public.orders', name: 'orders', type: 'TABLE' }),
    ).toEqual({ database: 'warehouse', schema: 'public', table: 'orders' });
  });
});
