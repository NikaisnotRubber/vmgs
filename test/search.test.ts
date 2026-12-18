import assert from 'node:assert/strict';
import test from 'node:test';
import { searchFilters } from '../src/search.ts';

test('multi-value search accepts full-width delimiters and deduplicates case-insensitively', () => {
  const params = new URLSearchParams({ member: 'Alice，BOB\n alice, bob', member_mode: 'multi' });
  assert.deepEqual(searchFilters(params).values, [['alice', 'bob']]);
});
