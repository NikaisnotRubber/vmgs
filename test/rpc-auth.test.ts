import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { createRpc } from '../src/rpc.ts';

test('RPC passes the original password only through the child input descriptor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ddp-fixture-'));
  const previousPath = process.env.PATH;
  try {
    await writeFile(join(directory, 'rpcclient'), String.raw`#!/bin/sh
set -eu
[ "$PASSWD_FD" = 0 ]
! env | grep -Eq '^PASSWD(_FILE)?='
[ "$*" = '--use-kerberos=off --client-protection=sign -U EXAMPLE/fixture -I 192.0.2.1 -c lsaquery 192.0.2.1' ]
IFS= read -r password
[ "$password" = ' demo % value ' ]
printf '%s\n' 'Domain Sid: S-1-5-21-100'
`, { mode: 0o700 });
    process.env.PATH = directory + delimiter + (previousPath ?? '');
    const rpc = createRpc({ domain: 'EXAMPLE', username: 'fixture', password: ' demo % value ' });
    assert.equal(await rpc('192.0.2.1', 'lsaquery'), 'Domain Sid: S-1-5-21-100\n');
    assert.throws(() => createRpc({ domain: 'EXAMPLE', username: 'fixture', password: 'line\nbreak' }));
    assert.throws(() => createRpc({ domain: 'EXAMPLE', username: 'fixture', password: '密'.repeat(43) }));
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
});
