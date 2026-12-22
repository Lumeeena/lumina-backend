/**
 * Deterministic contract id for a classic Stellar asset.
 *
 * Every classic asset has exactly one Stellar Asset Contract (SAC), and its
 * id is fully determined by the asset and the network passphrase. The
 * derivation mirrors what `Asset.contractId()` in stellar-base does:
 *
 * ```
 * sha256(
 *   envelopeTypeContractId (0x00000008)      -- 4 bytes
 *   || sha256(networkPassphrase)             -- 32 bytes (networkId)
 *   || contractIdPreimageFromAsset (0x00000001) -- 4 bytes
 *   || asset.toXDR()                         -- 4–52 bytes
 * )
 * ```
 *
 * The result is encoded as a Stellar StrKey `C...` address (version byte
 * 0x12).
 *
 * Checked against `Asset.contractId()` in classicAssetContractId.test.ts.
 */
import { Asset, StrKey } from '@stellar/stellar-sdk';

/**
 * Return the SAC contract id for `assetCode`/`assetIssuer` on the network
 * identified by `networkPassphrase`, or for XLM when both are null.
 *
 * Uses the stellar-base implementation directly so the derivation is always
 * identical to what the network produces.
 */
export function deriveClassicAssetContractId(
  assetCode: string | null,
  assetIssuer: string | null,
  networkPassphrase: string
): string {
  const asset =
    assetCode === null || assetIssuer === null
      ? Asset.native()
      : new Asset(assetCode, assetIssuer);
  return asset.contractId(networkPassphrase);
}

/**
 * True when `value` is a valid Stellar contract StrKey (`C...`).
 *
 * Used in tests and sanity assertions; never called on the hot indexing path.
 */
export function isContractId(value: string): boolean {
  try {
    StrKey.decodeContract(value);
    return true;
  } catch {
    return false;
  }
}
