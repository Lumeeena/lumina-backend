-- Migration: SAC contract id on classic assets (#591)
--
-- Every classic Stellar asset has a deterministic Stellar Asset Contract (SAC)
-- whose id is derived from the asset and the network passphrase. Without this
-- column, Soroban activity for a classic asset cannot be found from the asset
-- row; callers have to re-derive the id on every request.
--
-- The derivation mirrors stellar-base's Asset.contractId():
--
--   sha256(
--     \x00000008                      -- envelopeTypeContractId (4 bytes)
--     || sha256(network_passphrase)   -- networkId (32 bytes)
--     || \x00000001                   -- contractIdPreimageFromAsset (4 bytes)
--     || asset_xdr                   -- see below
--   )
--
-- asset_xdr for native XLM:    \x00000000  (4 bytes, type = 0)
-- asset_xdr for alphanum4 CODE:ISSUER:
--   \x00000001                 -- type = 1  (4 bytes)
--   || rpad(code, 4, '\x00')   -- zero-padded 4-byte code
--   || \x00000000              -- ed25519 key type  (4 bytes)
--   || decode(StrKey payload)  -- raw 32-byte public key
-- asset_xdr for alphanum12 CODE:ISSUER:
--   \x00000002                 -- type = 2  (4 bytes)
--   || rpad(code, 12, '\x00')  -- zero-padded 12-byte code
--   || \x00000000              -- ed25519 key type  (4 bytes)
--   || decode(StrKey payload)  -- raw 32-byte public key
--
-- The 32-byte SHA-256 hash is then encoded as a Stellar StrKey C... address:
--   base32(0x12 || hash || crc16_xmodem(0x12 || hash))
--
-- sha256(bytea) is a Postgres built-in since version 11; no extension is
-- required. The StrKey helper functions defined here are dropped at the end of
-- the migration to leave no residue.

\echo 'Running migration 20270101000000_asset_contract_id...'

-- ─── Column ──────────────────────────────────────────────────────────────────

ALTER TABLE assets
  ADD COLUMN IF NOT EXISTS contract_id TEXT;

-- ─── Helper: decode a G... StrKey to its raw 32-byte payload ─────────────────
--
-- A Stellar StrKey is base32(version_byte || payload || crc16(version_byte || payload)).
-- For G... account keys: version byte = 0x06, then 32 bytes of ed25519 public
-- key, then 2 bytes of CRC-16 (XMODEM). The base32 string is therefore:
--   ceil((1 + 32 + 2) * 8 / 5) = 56 characters with no padding.
--
-- base32 uses the RFC 4648 alphabet A–Z, 2–7 (A=0 … Z=25, 2=26 … 7=31).
-- We decode the 56-character string into 35 bytes and strip the first (version)
-- and last two (checksum) bytes to get the 32-byte key.

CREATE OR REPLACE FUNCTION _stellar_base32_decode(s TEXT) RETURNS BYTEA
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  alphabet TEXT := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  bits     BIGINT := 0;
  bit_len  INT := 0;
  result   BYTEA := '\x';
  ch       CHAR;
  val      INT;
  i        INT;
BEGIN
  FOR i IN 1..length(s) LOOP
    ch  := substring(s, i, 1);
    val := position(ch IN alphabet) - 1;
    IF val < 0 THEN
      RAISE EXCEPTION 'invalid base32 character: %', ch;
    END IF;
    bits    := (bits << 5) | val;
    bit_len := bit_len + 5;
    IF bit_len >= 8 THEN
      bit_len := bit_len - 8;
      result  := result || set_byte('\x00', 0, ((bits >> bit_len) & 255)::INT);
    END IF;
  END LOOP;
  RETURN result;
END;
$$;

-- Extract the raw 32-byte ed25519 key from a G... account StrKey.
CREATE OR REPLACE FUNCTION _stellar_strkey_to_bytes(gaddr TEXT) RETURNS BYTEA
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  raw BYTEA;
BEGIN
  raw := _stellar_base32_decode(gaddr);
  -- raw = version_byte (1) || key (32) || checksum (2) = 35 bytes
  RETURN substring(raw, 2, 32);
END;
$$;

-- ─── Helper: encode 32 raw bytes as a C... StrKey contract address ───────────
--
-- StrKey for contracts: version byte = 0x12, then 32 bytes, then 2-byte
-- CRC-16 XMODEM checksum over (version || payload), base32-encoded to 56 chars.

CREATE OR REPLACE FUNCTION _stellar_crc16_xmodem(data BYTEA) RETURNS INT
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  crc  INT := 0;
  b    INT;
  i    INT;
  j    INT;
BEGIN
  FOR i IN 0..octet_length(data)-1 LOOP
    b   := get_byte(data, i);
    crc := crc # (b << 8);
    FOR j IN 1..8 LOOP
      IF (crc & 32768) <> 0 THEN
        crc := ((crc << 1) & 65535) # 4129;
      ELSE
        crc := (crc << 1) & 65535;
      END IF;
    END LOOP;
  END LOOP;
  RETURN crc;
END;
$$;

CREATE OR REPLACE FUNCTION _stellar_strkey_encode_contract(hash BYTEA) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  alphabet  TEXT   := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  ver_byte  BYTEA  := '\x12';
  payload   BYTEA;
  crc       INT;
  crc_bytes BYTEA;
  full_data BYTEA;
  bits      BIGINT := 0;
  bit_len   INT    := 0;
  result    TEXT   := '';
  i         INT;
BEGIN
  payload   := ver_byte || hash;
  crc       := _stellar_crc16_xmodem(payload);
  -- CRC stored little-endian
  crc_bytes := set_byte('\x0000', 0, crc & 255) || set_byte('\x00', 0, (crc >> 8) & 255);
  full_data := payload || crc_bytes;

  FOR i IN 0..octet_length(full_data)-1 LOOP
    bits    := (bits << 8) | get_byte(full_data, i);
    bit_len := bit_len + 8;
    WHILE bit_len >= 5 LOOP
      bit_len := bit_len - 5;
      result  := result || substring(alphabet, ((bits >> bit_len) & 31)::INT + 1, 1);
    END LOOP;
  END LOOP;
  IF bit_len > 0 THEN
    result := result || substring(alphabet, ((bits << (5 - bit_len)) & 31)::INT + 1, 1);
  END IF;
  RETURN result;
END;
$$;

-- ─── Helper: build the asset XDR bytes ───────────────────────────────────────

CREATE OR REPLACE FUNCTION _stellar_asset_xdr(asset_code TEXT, asset_issuer TEXT) RETURNS BYTEA
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  code_len  INT;
  code_padded BYTEA;
BEGIN
  IF asset_code IS NULL OR asset_issuer IS NULL THEN
    -- native XLM: type = 0
    RETURN '\x00000000';
  END IF;
  code_len := length(asset_code);
  IF code_len <= 4 THEN
    -- alphanum4: type = 1, 4-byte zero-padded code, key type 0, 32-byte key
    code_padded := rpad(asset_code::bytea, 4, '\x00');
    RETURN '\x00000001' || code_padded || '\x00000000' || _stellar_strkey_to_bytes(asset_issuer);
  ELSE
    -- alphanum12: type = 2, 12-byte zero-padded code, key type 0, 32-byte key
    code_padded := rpad(asset_code::bytea, 12, '\x00');
    RETURN '\x00000002' || code_padded || '\x00000000' || _stellar_strkey_to_bytes(asset_issuer);
  END IF;
END;
$$;

-- ─── Helper: derive the SAC contract id ──────────────────────────────────────

CREATE OR REPLACE FUNCTION _stellar_sac_contract_id(
  asset_code       TEXT,
  asset_issuer     TEXT,
  network_passphrase TEXT
) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  network_id BYTEA;
  preimage   BYTEA;
  h          BYTEA;
BEGIN
  network_id := sha256(convert_to(network_passphrase, 'UTF8'));
  preimage   :=
    '\x00000008'          -- envelopeTypeContractId
    || network_id         -- sha256(passphrase)
    || '\x00000001'       -- contractIdPreimageFromAsset
    || _stellar_asset_xdr(asset_code, asset_issuer);
  h := sha256(preimage);
  RETURN _stellar_strkey_encode_contract(h);
END;
$$;

-- ─── Backfill ─────────────────────────────────────────────────────────────────
--
-- The network passphrase is fixed per network name. Only the three declared
-- networks are handled; any other network value is left NULL.

UPDATE assets
SET contract_id = _stellar_sac_contract_id(
      CASE WHEN asset_code = '' THEN NULL ELSE asset_code END,
      CASE WHEN asset_issuer = '' THEN NULL ELSE asset_issuer END,
      CASE network
        WHEN 'testnet'   THEN 'Test SDF Network ; September 2015'
        WHEN 'futurenet' THEN 'Test SDF Future Network ; October 2022'
        ELSE                  'Public Global Stellar Network ; September 2015'
      END
    )
WHERE contract_id IS NULL
  AND network IN ('mainnet', 'testnet', 'futurenet');

-- ─── Cleanup helper functions ─────────────────────────────────────────────────

DROP FUNCTION IF EXISTS _stellar_base32_decode(TEXT);
DROP FUNCTION IF EXISTS _stellar_strkey_to_bytes(TEXT);
DROP FUNCTION IF EXISTS _stellar_crc16_xmodem(BYTEA);
DROP FUNCTION IF EXISTS _stellar_strkey_encode_contract(BYTEA);
DROP FUNCTION IF EXISTS _stellar_asset_xdr(TEXT, TEXT);
DROP FUNCTION IF EXISTS _stellar_sac_contract_id(TEXT, TEXT, TEXT);

-- ─── Index ────────────────────────────────────────────────────────────────────
--
-- Contracts are looked up by contract_id when correlating token_transfers or
-- contract_events rows with an asset. The index is sparse (WHERE contract_id IS
-- NOT NULL) so it covers only rows that have been populated.

CREATE INDEX IF NOT EXISTS idx_assets_contract_id
  ON assets (contract_id, network)
  WHERE contract_id IS NOT NULL;

-- ─── History ──────────────────────────────────────────────────────────────────

INSERT INTO schema_migrations (version)
VALUES ('20270101000000_asset_contract_id')
ON CONFLICT (version) DO NOTHING;

\echo 'Migration 20270101000000_asset_contract_id complete.'
