import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseFlags } from './admin';

beforeEach(() => {
  delete process.env['NETWORK'];
});

test('defaults to mainnet, no force, and no positional arguments', () => {
  assert.deepEqual(parseFlags([]), { network: 'mainnet', force: false, rest: [] });
});

test('reads the network from the NETWORK environment variable when no flag is given', () => {
  process.env['NETWORK'] = 'testnet';
  assert.deepEqual(parseFlags(['show-state']), { network: 'testnet', force: false, rest: ['show-state'] });
});

test('accepts --network with a separate value', () => {
  assert.deepEqual(parseFlags(['--network', 'futurenet', 'show-gaps']), {
    network: 'futurenet',
    force: false,
    rest: ['show-gaps'],
  });
});

test('accepts --network=value', () => {
  assert.equal(parseFlags(['--network=testnet', 'show-state']).network, 'testnet');
});

test('--force is removed from the arguments and recorded', () => {
  assert.deepEqual(parseFlags(['reindex', '10', '20', '--force']), {
    network: 'mainnet',
    force: true,
    rest: ['reindex', '10', '20'],
  });
});

test('keeps positional arguments in order around the flags', () => {
  const parsed = parseFlags(['--force', 'reset-cursor', '--network', 'testnet', '500']);
  assert.deepEqual(parsed, { network: 'testnet', force: true, rest: ['reset-cursor', '500'] });
});
