import assert from 'node:assert/strict';
import test from 'node:test';
import { BG_OPTIONS, mergeSearchTerms, splitSearchTerms } from '../src/search-shared.ts';
import { InvalidRequest, parsePolicyRole, searchFilters } from '../src/search.ts';

test('splitSearchTerms and mergeSearchTerms split commas/newlines and deduplicate case-insensitively', () => {
  assert.deepEqual(splitSearchTerms('Alice，BOB\r\n alice, bob , '), ['Alice', 'BOB']);
  assert.deepEqual(mergeSearchTerms(['Alice'], ['alice', 'Carol', 'carol']), ['Alice', 'Carol']);
  assert.equal(BG_OPTIONS.length, 17);
});

test('multi-value search works in like, exact, and legacy multi modes', () => {
  const legacy = searchFilters(new URLSearchParams({ member: 'Alice，BOB\n alice, bob', member_mode: 'multi' }));
  assert.deepEqual(legacy.values, [['alice', 'bob']]);
  assert.equal(legacy.memberSearch, true);

  const exact = searchFilters(new URLSearchParams({ member: 'Alice，BOB\n alice, bob', member_mode: 'exact' }));
  assert.deepEqual(exact.values, [['alice', 'bob']]);
  assert.match(exact.where, /lower\(member_name\) = ANY\(\$2::text\[\]\)/);
  assert.equal(exact.memberSearch, true);

  const likeMulti = searchFilters(new URLSearchParams({ ps: 'VM-APP-01，VM-CAD-08\n vm-app-01', ps_mode: 'like' }));
  assert.deepEqual(likeMulti.values, [['%VM-APP-01%', '%VM-CAD-08%']]);
  assert.match(likeMulti.where, /COALESCE\(ps_computer_name, target_server_raw\) ILIKE ANY\(\$2::text\[\]\)/);

  const likeSingle = searchFilters(new URLSearchParams({ ps: 'VM-APP-01', ps_mode: 'like' }));
  assert.deepEqual(likeSingle.values, ['%VM-APP-01%']);
  assert.match(likeSingle.where, /COALESCE\(ps_computer_name, target_server_raw\) ILIKE \$2/);

  const emptyDelimiters = searchFilters(new URLSearchParams({ member: ' , ， \n ', member_mode: 'like' }));
  assert.equal(emptyDelimiters.memberSearch, false);
  assert.deepEqual(emptyDelimiters.values, []);
});

test('bg filter validates allowlist and compiles fuzzy policy_name ILIKE clause', () => {
  for (const bg of BG_OPTIONS) {
    const parsed = searchFilters(new URLSearchParams({ bg }));
    assert.deepEqual(parsed.values, [`%${bg}%`]);
    assert.match(parsed.where, /policy_name ILIKE \$2/);
    assert.equal(parsed.memberSearch, false);
  }

  assert.throws(
    () => searchFilters(new URLSearchParams({ bg: 'UNKNOWN_BG' })),
    InvalidRequest,
  );
});

test('searchFilters rejects more than 200 terms in a single field', () => {
  const tooMany = Array.from({ length: 201 }, (_, i) => `u${i}`).join(',');
  assert.throws(
    () => searchFilters(new URLSearchParams({ member: tooMany, member_mode: 'like' })),
    InvalidRequest,
  );
});

test('parsePolicyRole extracts 4th underscore-delimited segment', () => {
  assert.equal(parsePolicyRole('EVSBG_TWPJ_APABU_EE'), 'EE');
  assert.equal(parsePolicyRole('EVSBG_TWPJ_APABU_ME_EXTRA'), 'ME');
  assert.equal(parsePolicyRole('SHORT_POLICY'), '');
  assert.equal(parsePolicyRole(null), '');
});

test('searchFilters supports boolean filters for is_leader, is_deputy, and is_admin', () => {
  const filters = JSON.stringify({
    is_leader: { include: [true] },
    is_deputy: { exclude: [true] },
    is_admin: { include: [true, false] },
  });
  const compiled = searchFilters(new URLSearchParams({ filters }));
  assert.match(compiled.where, /COALESCE\(is_leader = ANY\(\$2::boolean\[\]\), false\)/);
  assert.match(compiled.where, /NOT \(COALESCE\(is_deputy = ANY\(\$3::boolean\[\]\), false\)\)/);
  assert.match(compiled.where, /COALESCE\(is_admin = ANY\(\$4::boolean\[\]\), false\)/);
  assert.deepEqual(compiled.values, [[true], [true], [true, false]]);
});
