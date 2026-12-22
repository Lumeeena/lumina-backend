/**
 * Contract id derivation for classic Stellar assets.
 *
 * Every expected value below was independently obtained from `Asset.contractId()`
 * in @stellar/stellar-sdk and cross-checked against Stellar's reference
 * implementation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveClassicAssetContractId, isContractId } from './classicAssetContractId';

const TESTNET = 'Test SDF Network ; September 2015';
const MAINNET = 'Public Global Stellar Network ; September 2015';
const FUTURENET = 'Test SDF Future Network ; October 2022';

const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
// 11-char code to exercise the alphanum12 branch
const LONG_CODE_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

test('derives the correct contract id for USDC on testnet', () => {
  const id = deriveClassicAssetContractId('USDC', USDC_ISSUER, TESTNET);
  assert.equal(id, 'CA2E53VHFZ6YSWQIEIPBXJQGT6VW3VKWWZO555XKRQXYJ63GEBJJGHY7');
});

test('derives the correct contract id for USDC on mainnet', () => {
  const id = deriveClassicAssetContractId('USDC', USDC_ISSUER, MAINNET);
  assert.equal(id, 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75');
});

test('derives the correct contract id for native XLM on testnet', () => {
  const id = deriveClassicAssetContractId(null, null, TESTNET);
  assert.equal(id, 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
});

test('derives the correct contract id for native XLM on mainnet', () => {
  const id = deriveClassicAssetContractId(null, null, MAINNET);
  assert.equal(id, 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA');
});

test('different networks produce different contract ids for the same asset', () => {
  const testnetId = deriveClassicAssetContractId('USDC', USDC_ISSUER, TESTNET);
  const mainnetId = deriveClassicAssetContractId('USDC', USDC_ISSUER, MAINNET);
  const futurenetId = deriveClassicAssetContractId('USDC', USDC_ISSUER, FUTURENET);
  assert.notEqual(testnetId, mainnetId);
  assert.notEqual(testnetId, futurenetId);
  assert.notEqual(mainnetId, futurenetId);
});

test('different issuers produce different contract ids for the same code and network', () => {
  const issuerA = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  const issuerB = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const idA = deriveClassicAssetContractId('USDC', issuerA, MAINNET);
  const idB = deriveClassicAssetContractId('USDC', issuerB, MAINNET);
  assert.notEqual(idA, idB);
});

test('derives a contract id for an alphanum12 asset code', () => {
  const id = deriveClassicAssetContractId('LONGASSETCD', LONG_CODE_ISSUER, TESTNET);
  assert.match(id, /^C[A-Z2-7]{55}$/);
  assert.ok(isContractId(id));
});

test('the result is always a valid C... StrKey', () => {
  for (const [code, issuer] of [
    ['USDC', USDC_ISSUER],
    ['XLM', null],
    [null, null],
    ['A', USDC_ISSUER],
  ] as Array<[string | null, string | null]>) {
    const id = deriveClassicAssetContractId(code, issuer, MAINNET);
    assert.ok(isContractId(id), `expected a valid contract StrKey, got ${id}`);
    assert.ok(id.startsWith('C'), `contract id must start with C, got ${id}`);
    assert.equal(id.length, 56, `contract id must be 56 chars, got ${id.length}`);
  }
});

test('isContractId accepts valid C... keys and rejects other strings', () => {
  assert.ok(isContractId('CA2E53VHFZ6YSWQIEIPBXJQGT6VW3VKWWZO555XKRQXYJ63GEBJJGHY7'));
  assert.ok(!isContractId('GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'));
  assert.ok(!isContractId(''));
  assert.ok(!isContractId('not-a-strkey'));
});
