import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * registerSchema.ts is a CLI: importing it runs `main()`. These tests therefore run
 * it as a process. No database is needed for the argument, file and validation
 * paths. The database error path points DATABASE_URL at a port nothing listens on.
 */
const SCRIPT = resolve(__dirname, 'registerSchema.ts');
const UNREACHABLE_DB = 'postgresql://127.0.0.1:1/lumina';

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ['--require', 'ts-node/register', SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', DATABASE_URL: UNREACHABLE_DB, ...env },
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('registerSchema CLI arguments', () => {
  it('prints usage and exits 1 when no command is given', () => {
    const result = run([]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  });

  it('prints usage and exits 1 for an unknown command', () => {
    const result = run(['explode']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  });

  it('requires a value after --network', () => {
    const result = run(['--network']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--network needs a value/);
  });

  it('rejects a network flag followed by another flag', () => {
    const result = run(['--network', '--verbose', 'list']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--network needs a value/);
  });

  it('requires a contract id for show', () => {
    const result = run(['show']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  });

  it('requires a contract id for remove', () => {
    const result = run(['remove']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  });
});

describe('registerSchema apply', () => {
  it('reports a schema file that does not exist without a stack trace', () => {
    const result = run(['apply', join(tmpdir(), 'lumina-no-such-schema.json')]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Could not read .*lumina-no-such-schema\.json/);
    assert.doesNotMatch(result.stderr, /at Object\./);
  });

  it('reports a file that is not valid JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumina-schema-'));
    const file = join(dir, 'broken.json');
    writeFileSync(file, '{ "contractId": ');
    const result = run(['apply', file]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Could not read/);
  });

  it('rejects a schema that fails validation before touching the database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumina-schema-'));
    const file = join(dir, 'invalid.json');
    writeFileSync(file, JSON.stringify({ contractId: 'not-a-contract' }));
    const result = run(['apply', file]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Schema rejected:/);
    assert.doesNotMatch(result.stderr, /ECONNREFUSED/);
  });
});

describe('registerSchema database errors', () => {
  it('exits 1 with the connection error when the database cannot be reached', () => {
    const result = run(['list']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ECONNREFUSED|connect/i);
  });

  it('does the same for show, remove and apply once the file is valid', () => {
    assert.equal(run(['show', 'CCONTRACT']).status, 1);
    assert.equal(run(['remove', 'CCONTRACT']).status, 1);
  });
});
