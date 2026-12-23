/**
 * Soroban RPC `getLedgers` as a ledger source (issue #593).
 *
 * `getLedgers` returns each ledger's `LedgerCloseMeta` XDR. This module decodes
 * it into the same `HorizonLedger`, `HorizonTransaction` and `HorizonOperation`
 * records the Horizon client returns, so `fetchAndIndexLedger` feeds them to
 * the same `indexLedger` write path and the same integrity checks.
 *
 * The records mirror what Horizon's `/ledgers/{n}`, `/ledgers/{n}/transactions`
 * and `/ledgers/{n}/operations` return as the indexer requests them:
 *
 * - Only successful transactions, and only their operations, are returned
 *   (Horizon's `include_failed` defaults to false). The ledger's
 *   `failed_transaction_count` still counts the failed ones.
 * - Transaction and operation ids are Horizon's TOIDs: ledger << 32, the
 *   transaction's 1-based application order << 12, the operation's 1-based
 *   index. Application order counts failed transactions too.
 * - Timestamps are second-precision ISO strings (`2024-01-01T00:00:00Z`), as
 *   Horizon formats them.
 * - Operation fields carry Horizon's names and formats: amounts as 7-decimal
 *   strings, assets as `asset_type` / `asset_code` / `asset_issuer`, int64s
 *   as strings, and the fields Horizon derives from results, ledger-entry
 *   changes and events (path payment amounts, liquidity pool reserves,
 *   Stellar Asset Contract balance changes).
 *
 * Two things Horizon has are not reproduced, by design: the `_links` block
 * (URLs of a particular Horizon instance, meaningless here) and effects,
 * which Horizon computes with its own effect processor; the RPC source
 * returns no effects. See docs/HORIZON_CONTRACT.md#soroban-rpc-ledger-source.
 */
import { Asset, StrKey, TransactionBuilder, getLiquidityPoolId, xdr } from '@stellar/stellar-sdk';
import type { HorizonLedger, HorizonOperation, HorizonTransaction } from '@lumina/shared';

export interface RpcLedgerRecord {
  sequence: number;
  hash?: string;
  ledgerCloseTime?: string;
  headerXdr?: string;
  metadataXdr: string;
}

export interface DecodedLedger {
  ledger: HorizonLedger;
  transactions: HorizonTransaction[];
  operations: HorizonOperation[];
}

// ─── formatting helpers ──────────────────────────────────────────────────────

const STROOPS = 10_000_000n;

/** Stroops to Horizon's 7-decimal amount string. */
export function formatAmount(stroops: xdr.Int64 | bigint | string | number): string {
  let value = BigInt(stroops.toString());
  const negative = value < 0n;
  if (negative) value = -value;
  const whole = value / STROOPS;
  const fraction = (value % STROOPS).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

/** A price n/d as Horizon prints it: the quotient rounded to 7 decimals. */
function formatPrice(n: number, d: number): string {
  const scaled = (BigInt(n) * 10n ** 8n) / BigInt(d);
  // Round half away from zero at the 7th decimal, as big.Rat.FloatString does.
  const rounded = (scaled + 5n) / 10n;
  return formatAmount(rounded);
}

function closeTimeIso(seconds: bigint | number): string {
  return new Date(Number(seconds) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function toid(ledger: number, txOrder: number, opIndex: number): string {
  return ((BigInt(ledger) << 32n) | (BigInt(txOrder) << 12n) | BigInt(opIndex)).toString();
}

function accountId(account: xdr.AccountId | xdr.PublicKey): string {
  return StrKey.encodeEd25519PublicKey(account.ed25519());
}

/** A muxed account as Horizon reports it: the G address, plus the M form and id when muxed. */
function muxed(account: xdr.MuxedAccount, field: string): Record<string, string> {
  if (account.switch().name === 'keyTypeEd25519') {
    return { [field]: StrKey.encodeEd25519PublicKey(account.ed25519()) };
  }
  const med = account.med25519();
  const address = StrKey.encodeEd25519PublicKey(med.ed25519());
  const raw = Buffer.alloc(40);
  med.ed25519().copy(raw, 0);
  raw.writeBigUInt64BE(BigInt(med.id().toString()), 32);
  return {
    [field]: address,
    [`${field}_muxed`]: StrKey.encodeMed25519PublicKey(raw),
    [`${field}_muxed_id`]: med.id().toString(),
  };
}

function assetCode(raw: Buffer | string): string {
  return (typeof raw === 'string' ? raw : raw.toString('latin1')).replace(/\0+$/, '');
}

interface AssetFields {
  type: string;
  code?: string;
  issuer?: string;
}

function assetFields(asset: xdr.Asset | xdr.ChangeTrustAsset | xdr.TrustLineAsset): AssetFields {
  switch (asset.switch().name) {
    case 'assetTypeNative':
      return { type: 'native' };
    case 'assetTypeCreditAlphanum4': {
      const a = (asset as xdr.Asset).alphaNum4();
      return { type: 'credit_alphanum4', code: assetCode(a.assetCode()), issuer: accountId(a.issuer()) };
    }
    case 'assetTypeCreditAlphanum12': {
      const a = (asset as xdr.Asset).alphaNum12();
      return { type: 'credit_alphanum12', code: assetCode(a.assetCode()), issuer: accountId(a.issuer()) };
    }
    default:
      return { type: 'liquidity_pool_shares' };
  }
}

function assetPrefixed(prefix: string, asset: xdr.Asset | xdr.TrustLineAsset): Record<string, string> {
  const fields = assetFields(asset);
  return {
    [`${prefix}asset_type`]: fields.type,
    ...(fields.code === undefined ? {} : { [`${prefix}asset_code`]: fields.code }),
    ...(fields.issuer === undefined ? {} : { [`${prefix}asset_issuer`]: fields.issuer }),
  };
}

/** `native` or `CODE:ISSUER`, Horizon's canonical asset string. */
function canonicalAsset(asset: xdr.Asset): string {
  const fields = assetFields(asset);
  return fields.type === 'native' ? 'native' : `${fields.code}:${fields.issuer}`;
}

/** Liquidity pool ids are XDR `Hash` values, Buffers at runtime. */
function poolId(id: xdr.Hash | Buffer): string {
  return Buffer.from(id as unknown as Buffer).toString('hex');
}

function claimableBalanceId(id: xdr.ClaimableBalanceId): string {
  return id.toXDR('hex');
}

function flagsOf(value: number, names: Record<number, string>): { ints: number[]; names: string[] } {
  const ints: number[] = [];
  const out: string[] = [];
  for (const bit of Object.keys(names).map(Number).sort((a, b) => a - b)) {
    if (value & bit) {
      ints.push(bit);
      out.push(names[bit]!);
    }
  }
  return { ints, names: out };
}

const ACCOUNT_FLAGS: Record<number, string> = {
  1: 'auth_required',
  2: 'auth_revocable',
  4: 'auth_immutable',
  8: 'auth_clawback_enabled',
};

const TRUSTLINE_FLAGS: Record<number, string> = {
  1: 'authorized',
  2: 'authorized_to_maintain_liabilites', // sic: Horizon's spelling
  4: 'clawback_enabled',
};

function signerKey(key: xdr.SignerKey): string {
  switch (key.switch().name) {
    case 'signerKeyTypeEd25519':
      return StrKey.encodeEd25519PublicKey(key.ed25519());
    case 'signerKeyTypePreAuthTx':
      return StrKey.encodePreAuthTx(key.preAuthTx());
    case 'signerKeyTypeHashX':
      return StrKey.encodeSha256Hash(key.hashX());
    default: {
      const payload = key.ed25519SignedPayload();
      return StrKey.encodeSignedPayload(payload.toXDR());
    }
  }
}

function predicate(p: xdr.ClaimPredicate): Record<string, unknown> {
  switch (p.switch().name) {
    case 'claimPredicateUnconditional':
      return { unconditional: true };
    case 'claimPredicateAnd':
      return { and: p.andPredicates().map(predicate) };
    case 'claimPredicateOr':
      return { or: p.orPredicates().map(predicate) };
    case 'claimPredicateNot': {
      const inner = p.notPredicate();
      return { not: inner ? predicate(inner) : {} };
    }
    case 'claimPredicateBeforeAbsoluteTime': {
      const seconds = BigInt(p.absBefore().toString());
      return { abs_before: closeTimeIsoSafe(seconds), abs_before_epoch: seconds.toString() };
    }
    default:
      return { rel_before: p.relBefore().toString() };
  }
}

/** Horizon clamps absolute predicates past year 9999 when rendering them as times. */
function closeTimeIsoSafe(seconds: bigint): string {
  const max = 253402300799n; // 9999-12-31T23:59:59Z
  return closeTimeIso(seconds > max ? max : seconds);
}

// ─── ledger-entry change helpers ─────────────────────────────────────────────

type EntryState = { pre?: xdr.LedgerEntry; post?: xdr.LedgerEntry };

/** Pre/post state of each liquidity pool an operation changed. */
function poolChanges(changes: xdr.LedgerEntryChange[]): Map<string, EntryState> {
  const out = new Map<string, EntryState>();
  for (const change of changes) {
    const kind = change.switch().name;
    let entry: xdr.LedgerEntry | undefined;
    if (kind === 'ledgerEntryState') entry = change.state();
    else if (kind === 'ledgerEntryUpdated') entry = change.updated();
    else if (kind === 'ledgerEntryCreated') entry = change.created();
    if (!entry || entry.data().switch().name !== 'liquidityPool') continue;
    const id = poolId(entry.data().liquidityPool().liquidityPoolId());
    const state = out.get(id) ?? {};
    if (kind === 'ledgerEntryState') state.pre = entry;
    else state.post = entry;
    out.set(id, state);
  }
  return out;
}

function poolReserves(entry: xdr.LedgerEntry | undefined) {
  if (!entry) return undefined;
  const cp = entry.data().liquidityPool().body().constantProduct();
  return {
    assetA: cp.params().assetA(),
    assetB: cp.params().assetB(),
    reserveA: BigInt(cp.reserveA().toString()),
    reserveB: BigInt(cp.reserveB().toString()),
    shares: BigInt(cp.totalPoolShares().toString()),
  };
}

/** Ledger-entry changes paired into pre/post states, as Horizon's ingest does. */
function pairedChanges(changes: xdr.LedgerEntryChange[]): EntryState[] {
  const out: EntryState[] = [];
  let pending: xdr.LedgerEntry | undefined;
  for (const change of changes) {
    switch (change.switch().name) {
      case 'ledgerEntryState':
        pending = change.state();
        break;
      case 'ledgerEntryUpdated':
        out.push({ pre: pending, post: change.updated() });
        pending = undefined;
        break;
      case 'ledgerEntryCreated':
        out.push({ post: change.created() });
        break;
      case 'ledgerEntryRemoved':
        out.push({ pre: pending });
        pending = undefined;
        break;
      default:
        break;
    }
  }
  return out;
}

function entrySponsor(entry: xdr.LedgerEntry): string | undefined {
  const ext = entry.ext();
  if (ext.switch() !== 1) return undefined;
  const sponsor = ext.v1().sponsoringId();
  return sponsor ? accountId(sponsor) : undefined;
}

function signerSponsors(entry: xdr.LedgerEntry | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!entry || entry.data().switch().name !== 'account') return out;
  const account = entry.data().account();
  const ext = account.ext();
  if (ext.switch() !== 1 || ext.v1().ext().switch() !== 2) return out;
  const ids = ext.v1().ext().v2().signerSponsoringIDs();
  account.signers().forEach((signer, i) => {
    const id = ids[i];
    if (id) out.set(signerKey(signer.key()), accountId(id));
  });
  return out;
}

/**
 * Horizon's `sponsor`: for a set_options that adds a signer, the signer's new
 * sponsor; otherwise the sponsor of the first ledger entry the operation
 * created.
 */
function operationSponsor(op: xdr.Operation, changes: xdr.LedgerEntryChange[]): string | undefined {
  const body = op.body();
  const signer = body.switch().name === 'setOptions' ? body.setOptionsOp().signer() : null;
  const key = signer ? signerKey(signer.key()) : undefined;
  for (const change of pairedChanges(changes)) {
    if (key && change.post && change.post.data().switch().name === 'account') {
      const post = signerSponsors(change.post).get(key);
      const pre = signerSponsors(change.pre).get(key);
      if (post && post !== pre) return post;
    }
    if (change.pre || !change.post) continue;
    const sponsor = entrySponsor(change.post);
    if (sponsor) return sponsor;
  }
  return undefined;
}

// ─── contract events (Stellar Asset Contract balance changes) ────────────────

function scValToString(value: xdr.ScVal): string | undefined {
  const kind = value.switch().name;
  if (kind === 'scvString') return value.str().toString();
  if (kind === 'scvSymbol') return value.sym().toString();
  return undefined;
}

function scAddress(value: xdr.ScVal): string | undefined {
  if (value.switch().name !== 'scvAddress') return undefined;
  const address = value.address();
  switch (address.switch().name) {
    case 'scAddressTypeAccount':
      return accountId(address.accountId());
    case 'scAddressTypeContract':
      return StrKey.encodeContract(address.contractId() as unknown as Buffer);
    case 'scAddressTypeMuxedAccount': {
      const m = address.muxedAccount();
      const raw = Buffer.alloc(40);
      m.ed25519().copy(raw, 0);
      raw.writeBigUInt64BE(BigInt(m.id().toString()), 32);
      return StrKey.encodeMed25519PublicKey(raw);
    }
    default:
      return undefined;
  }
}

function i128Amount(value: xdr.ScVal): bigint | undefined {
  let v = value;
  // CAP-67 transfer data may be a map with an `amount` key.
  if (v.switch().name === 'scvMap') {
    const entry = (v.map() ?? []).find(e => scValToString(e.key()) === 'amount');
    if (!entry) return undefined;
    v = entry.val();
  }
  if (v.switch().name !== 'scvI128') return undefined;
  const parts = v.i128();
  return (BigInt(parts.hi().toString()) << 64n) | BigInt(parts.lo().toString());
}

/** CAP-67: a transfer to a muxed destination carries `to_muxed_id` in its data map. */
function toMuxedId(data: xdr.ScVal): string | undefined {
  if (data.switch().name !== 'scvMap') return undefined;
  const entry = (data.map() ?? []).find(e => scValToString(e.key()) === 'to_muxed_id');
  if (!entry) return undefined;
  const value = entry.val();
  switch (value.switch().name) {
    case 'scvU64':
      return value.u64().toString();
    case 'scvString':
      return value.str().toString();
    case 'scvBytes':
      return value.bytes().toString('base64');
    default:
      return undefined;
  }
}

function assetFromSacName(name: string): Asset | undefined {
  if (name === 'native') return Asset.native();
  const [code, issuer] = name.split(':');
  if (!code || !issuer || !StrKey.isValidEd25519PublicKey(issuer)) return undefined;
  try {
    return new Asset(code, issuer);
  } catch {
    return undefined;
  }
}

/** Horizon's `asset_balance_changes`: transfers, mints, burns and clawbacks emitted by a Stellar Asset Contract. */
function assetBalanceChanges(events: xdr.ContractEvent[], passphrase: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const event of events) {
    if (event.type().name !== 'contract') continue;
    const contractIdRaw = event.contractId();
    if (!contractIdRaw) continue;
    const body = event.body().v0();
    const topics = body.topics();
    const name = topics[0] ? scValToString(topics[0]) : undefined;
    if (!name || !['transfer', 'mint', 'burn', 'clawback'].includes(name)) continue;
    const assetTopic = topics[topics.length - 1];
    const sacName = assetTopic ? scValToString(assetTopic) : undefined;
    const asset = sacName ? assetFromSacName(sacName) : undefined;
    if (!asset) continue;
    const contractId = StrKey.encodeContract(contractIdRaw as unknown as Buffer);
    if (asset.contractId(passphrase) !== contractId) continue;
    const amount = i128Amount(body.data());
    if (amount === undefined) continue;

    const fields = assetFields(asset.toXDRObject());
    const row: Record<string, unknown> = {
      asset_type: fields.type,
      ...(fields.code === undefined ? {} : { asset_code: fields.code }),
      ...(fields.issuer === undefined ? {} : { asset_issuer: fields.issuer }),
      type: name,
    };
    const a1 = topics[1] ? scAddress(topics[1]) : undefined;
    const a2 = topics[2] ? scAddress(topics[2]) : undefined;
    if (name === 'transfer') {
      row.from = a1;
      row.to = a2;
      const muxedId = toMuxedId(body.data());
      if (muxedId !== undefined) row.destination_muxed_id = muxedId;
    } else if (name === 'mint') {
      // mint(admin, to) before CAP-67, mint(to) after it.
      row.to = topics.length === 4 ? a2 : a1;
    } else if (name === 'burn') {
      row.from = a1;
    } else {
      // clawback(admin, from) before CAP-67, clawback(from) after it.
      row.from = topics.length === 4 ? a2 : a1;
    }
    row.amount = formatAmount(amount);
    out.push(row);
  }
  return out;
}

/**
 * Horizon prints a parameter's type as the Go XDR union arm name: B, U32, I128,
 * Str, Sym, Vec, Map, Address, Bytes, Instance, NonceKey … and "" for the
 * void-armed types. The JS arm names are the same in lower camel case.
 */
function scValTypeName(value: xdr.ScVal): string {
  const arm = (value as unknown as { arm(): unknown }).arm();
  return typeof arm === 'string' && arm.length > 0 ? arm.charAt(0).toUpperCase() + arm.slice(1) : '';
}

function serializeParameters(values: xdr.ScVal[]): { value: string; type: string }[] {
  return values.map(value => ({ value: value.toXDR('base64'), type: scValTypeName(value) }));
}

// ─── operations ──────────────────────────────────────────────────────────────

interface OperationContext {
  ledger: number;
  txOrder: number;
  index: number; // 0-based within the transaction
  txHash: string;
  txSource: xdr.MuxedAccount;
  createdAt: string;
  allOps: xdr.Operation[];
  opResult: xdr.OperationResult | undefined;
  changes: xdr.LedgerEntryChange[];
  events: xdr.ContractEvent[];
  passphrase: string;
}

const TYPE_NAMES: Record<string, [string, number]> = {
  createAccount: ['create_account', 0],
  payment: ['payment', 1],
  pathPaymentStrictReceive: ['path_payment_strict_receive', 2],
  manageSellOffer: ['manage_sell_offer', 3],
  createPassiveSellOffer: ['create_passive_sell_offer', 4],
  setOptions: ['set_options', 5],
  changeTrust: ['change_trust', 6],
  allowTrust: ['allow_trust', 7],
  accountMerge: ['account_merge', 8],
  inflation: ['inflation', 9],
  manageData: ['manage_data', 10],
  bumpSequence: ['bump_sequence', 11],
  manageBuyOffer: ['manage_buy_offer', 12],
  pathPaymentStrictSend: ['path_payment_strict_send', 13],
  createClaimableBalance: ['create_claimable_balance', 14],
  claimClaimableBalance: ['claim_claimable_balance', 15],
  beginSponsoringFutureReserves: ['begin_sponsoring_future_reserves', 16],
  endSponsoringFutureReserves: ['end_sponsoring_future_reserves', 17],
  revokeSponsorship: ['revoke_sponsorship', 18],
  clawback: ['clawback', 19],
  clawbackClaimableBalance: ['clawback_claimable_balance', 20],
  setTrustLineFlags: ['set_trust_line_flags', 21],
  liquidityPoolDeposit: ['liquidity_pool_deposit', 22],
  liquidityPoolWithdraw: ['liquidity_pool_withdraw', 23],
  invokeHostFunction: ['invoke_host_function', 24],
  extendFootprintTtl: ['extend_footprint_ttl', 25],
  restoreFootprint: ['restore_footprint', 26],
};

function opSource(op: xdr.Operation, ctx: OperationContext): xdr.MuxedAccount {
  return op.sourceAccount() ?? ctx.txSource;
}

function innerResult(ctx: OperationContext) {
  return ctx.opResult?.switch().name === 'opInner' ? ctx.opResult.tr() : undefined;
}

function pathFields(path: xdr.Asset[]) {
  return path.map(asset => {
    const f = assetFields(asset);
    return { asset_type: f.type, ...(f.code === undefined ? {} : { asset_code: f.code, asset_issuer: f.issuer }) };
  });
}

function offerFields(amount: xdr.Int64, price: xdr.Price, buying: xdr.Asset, selling: xdr.Asset) {
  return {
    amount: formatAmount(amount),
    price: formatPrice(price.n(), price.d()),
    price_r: { n: price.n(), d: price.d() },
    ...assetPrefixed('buying_', buying),
    ...assetPrefixed('selling_', selling),
  };
}

function operationDetails(op: xdr.Operation, ctx: OperationContext): Record<string, unknown> {
  const body = op.body();
  const source = opSource(op, ctx);
  switch (body.switch().name) {
    case 'createAccount': {
      const b = body.createAccountOp();
      return {
        starting_balance: formatAmount(b.startingBalance()),
        ...muxed(source, 'funder'),
        account: accountId(b.destination()),
      };
    }
    case 'payment': {
      const b = body.paymentOp();
      return {
        ...assetPrefixed('', b.asset()),
        ...muxed(source, 'from'),
        ...muxed(b.destination(), 'to'),
        amount: formatAmount(b.amount()),
      };
    }
    case 'pathPaymentStrictReceive': {
      const b = body.pathPaymentStrictReceiveOp();
      const result = innerResult(ctx)?.pathPaymentStrictReceiveResult();
      // The amount sent: the last offer claimed's sold amount… Horizon reads
      // it from the result's success.last plus the offers; simplest is the
      // sum of what the path's first hop took from the source.
      const sent = result?.switch().name === 'pathPaymentStrictReceiveSuccess'
        ? sourceAmountStrictReceive(result.success(), b.sendAsset(), b.destAmount())
        : 0n;
      return {
        ...assetPrefixed('', b.destAsset()),
        ...muxed(source, 'from'),
        ...muxed(b.destination(), 'to'),
        amount: formatAmount(b.destAmount()),
        path: pathFields(b.path()),
        source_amount: formatAmount(sent),
        source_max: formatAmount(b.sendMax()),
        ...assetPrefixed('source_', b.sendAsset()),
      };
    }
    case 'pathPaymentStrictSend': {
      const b = body.pathPaymentStrictSendOp();
      const result = innerResult(ctx)?.pathPaymentStrictSendResult();
      const received = result?.switch().name === 'pathPaymentStrictSendSuccess'
        ? BigInt(result.success().last().amount().toString())
        : 0n;
      return {
        ...assetPrefixed('', b.destAsset()),
        ...muxed(source, 'from'),
        ...muxed(b.destination(), 'to'),
        amount: formatAmount(received),
        path: pathFields(b.path()),
        source_amount: formatAmount(b.sendAmount()),
        destination_min: formatAmount(b.destMin()),
        ...assetPrefixed('source_', b.sendAsset()),
      };
    }
    case 'manageSellOffer': {
      const b = body.manageSellOfferOp();
      return { ...offerFields(b.amount(), b.price(), b.buying(), b.selling()), offer_id: b.offerId().toString() };
    }
    case 'manageBuyOffer': {
      const b = body.manageBuyOfferOp();
      return { ...offerFields(b.buyAmount(), b.price(), b.buying(), b.selling()), offer_id: b.offerId().toString() };
    }
    case 'createPassiveSellOffer': {
      const b = body.createPassiveSellOfferOp();
      return offerFields(b.amount(), b.price(), b.buying(), b.selling());
    }
    case 'setOptions': {
      const b = body.setOptionsOp();
      const out: Record<string, unknown> = {};
      const home = b.homeDomain();
      if (home !== null && home !== undefined) out.home_domain = home.toString();
      const inflation = b.inflationDest();
      if (inflation) out.inflation_dest = accountId(inflation);
      const master = b.masterWeight();
      if (master !== null && master !== undefined) out.master_key_weight = master;
      const signer = b.signer();
      if (signer) {
        out.signer_key = signerKey(signer.key());
        out.signer_weight = signer.weight();
      }
      const set = b.setFlags();
      if (set !== null && set !== undefined && set !== 0) {
        const f = flagsOf(set, ACCOUNT_FLAGS);
        out.set_flags = f.ints;
        out.set_flags_s = f.names;
      }
      const clear = b.clearFlags();
      if (clear !== null && clear !== undefined && clear !== 0) {
        const f = flagsOf(clear, ACCOUNT_FLAGS);
        out.clear_flags = f.ints;
        out.clear_flags_s = f.names;
      }
      const low = b.lowThreshold();
      if (low !== null && low !== undefined) out.low_threshold = low;
      const med = b.medThreshold();
      if (med !== null && med !== undefined) out.med_threshold = med;
      const high = b.highThreshold();
      if (high !== null && high !== undefined) out.high_threshold = high;
      return out;
    }
    case 'changeTrust': {
      const b = body.changeTrustOp();
      const line = b.line();
      const out: Record<string, unknown> = {};
      if (line.switch().name === 'assetTypePoolShare') {
        out.asset_type = 'liquidity_pool_shares';
        const cp = line.liquidityPool().constantProduct();
        const id = getLiquidityPoolId('constant_product', {
          assetA: Asset.fromOperation(cp.assetA()),
          assetB: Asset.fromOperation(cp.assetB()),
          fee: cp.fee(),
        });
        out.liquidity_pool_id = id.toString('hex');
      } else {
        Object.assign(out, assetPrefixed('', line as unknown as xdr.Asset));
        out.trustee = out.asset_issuer;
      }
      out.limit = formatAmount(b.limit());
      Object.assign(out, muxed(source, 'trustor'));
      return out;
    }
    case 'allowTrust': {
      const b = body.allowTrustOp();
      const code = b.asset();
      const raw = code.switch().name === 'assetTypeCreditAlphanum4' ? code.assetCode4() : code.assetCode12();
      const codeStr = assetCode(raw);
      const authorize = b.authorize();
      const trustee = muxed(source, 'trustee');
      return {
        asset_type: code.switch().name === 'assetTypeCreditAlphanum4' ? 'credit_alphanum4' : 'credit_alphanum12',
        asset_code: codeStr,
        asset_issuer: trustee.trustee,
        ...trustee,
        trustor: accountId(b.trustor()),
        authorize: (authorize & 1) !== 0,
        authorize_to_maintain_liabilities: (authorize & 2) !== 0,
      };
    }
    case 'accountMerge':
      return { ...muxed(source, 'account'), ...muxed(body.destination(), 'into') };
    case 'inflation':
      return {};
    case 'manageData': {
      const b = body.manageDataOp();
      const value = b.dataValue();
      return { name: b.dataName().toString(), value: value ? value.toString('base64') : '' };
    }
    case 'bumpSequence':
      return { bump_to: body.bumpSequenceOp().bumpTo().toString() };
    case 'createClaimableBalance': {
      const b = body.createClaimableBalanceOp();
      return {
        asset: canonicalAsset(b.asset()),
        amount: formatAmount(b.amount()),
        claimants: b.claimants().map(c => {
          const v0 = c.v0();
          return { destination: accountId(v0.destination()), predicate: predicate(v0.predicate()) };
        }),
      };
    }
    case 'claimClaimableBalance':
      return {
        balance_id: claimableBalanceId(body.claimClaimableBalanceOp().balanceId()),
        ...muxed(source, 'claimant'),
      };
    case 'beginSponsoringFutureReserves':
      return { sponsored_id: accountId(body.beginSponsoringFutureReservesOp().sponsoredId()) };
    case 'endSponsoringFutureReserves': {
      // The sponsor is the source of the matching begin op earlier in the transaction.
      const sponsored = StrKey.encodeEd25519PublicKey(
        source.switch().name === 'keyTypeEd25519' ? source.ed25519() : source.med25519().ed25519()
      );
      for (let i = ctx.index - 1; i >= 0; i--) {
        const prior = ctx.allOps[i]!;
        if (prior.body().switch().name !== 'beginSponsoringFutureReserves') continue;
        if (accountId(prior.body().beginSponsoringFutureReservesOp().sponsoredId()) !== sponsored) continue;
        return muxed(opSource(prior, ctx), 'begin_sponsor');
      }
      return {};
    }
    case 'revokeSponsorship':
      return revokeSponsorshipDetails(body.revokeSponsorshipOp());
    case 'clawback': {
      const b = body.clawbackOp();
      return { ...assetPrefixed('', b.asset()), ...muxed(b.from(), 'from'), amount: formatAmount(b.amount()) };
    }
    case 'clawbackClaimableBalance':
      return { balance_id: claimableBalanceId(body.clawbackClaimableBalanceOp().balanceId()) };
    case 'setTrustLineFlags': {
      const b = body.setTrustLineFlagsOp();
      const out: Record<string, unknown> = { ...assetPrefixed('', b.asset()), trustor: accountId(b.trustor()) };
      const set = flagsOf(b.setFlags(), TRUSTLINE_FLAGS);
      if (set.ints.length) {
        out.set_flags = set.ints;
        out.set_flags_s = set.names;
      }
      const clear = flagsOf(b.clearFlags(), TRUSTLINE_FLAGS);
      if (clear.ints.length) {
        out.clear_flags = clear.ints;
        out.clear_flags_s = clear.names;
      }
      return out;
    }
    case 'liquidityPoolDeposit': {
      const b = body.liquidityPoolDepositOp();
      const id = poolId(b.liquidityPoolId());
      const state = poolChanges(ctx.changes).get(id);
      const pre = poolReserves(state?.pre);
      const post = poolReserves(state?.post);
      const assets = post ?? pre;
      const reserve = (asset: xdr.Asset | undefined, amount: bigint) => ({
        asset: asset ? canonicalAsset(asset) : '',
        amount: formatAmount(amount),
      });
      return {
        liquidity_pool_id: id,
        reserves_max: [reserve(assets?.assetA, BigInt(b.maxAmountA().toString())), reserve(assets?.assetB, BigInt(b.maxAmountB().toString()))],
        min_price: formatPrice(b.minPrice().n(), b.minPrice().d()),
        min_price_r: { n: b.minPrice().n(), d: b.minPrice().d() },
        max_price: formatPrice(b.maxPrice().n(), b.maxPrice().d()),
        max_price_r: { n: b.maxPrice().n(), d: b.maxPrice().d() },
        reserves_deposited: [
          reserve(assets?.assetA, pre && post ? post.reserveA - pre.reserveA : 0n),
          reserve(assets?.assetB, pre && post ? post.reserveB - pre.reserveB : 0n),
        ],
        shares_received: formatAmount(pre && post ? post.shares - pre.shares : 0n),
      };
    }
    case 'liquidityPoolWithdraw': {
      const b = body.liquidityPoolWithdrawOp();
      const id = poolId(b.liquidityPoolId());
      const state = poolChanges(ctx.changes).get(id);
      const pre = poolReserves(state?.pre);
      const post = poolReserves(state?.post);
      const assets = post ?? pre;
      const reserve = (asset: xdr.Asset | undefined, amount: bigint) => ({
        asset: asset ? canonicalAsset(asset) : '',
        amount: formatAmount(amount),
      });
      return {
        liquidity_pool_id: id,
        reserves_min: [reserve(assets?.assetA, BigInt(b.minAmountA().toString())), reserve(assets?.assetB, BigInt(b.minAmountB().toString()))],
        shares: formatAmount(b.amount()),
        reserves_received: [
          reserve(assets?.assetA, pre ? pre.reserveA - (post?.reserveA ?? 0n) : 0n),
          reserve(assets?.assetB, pre ? pre.reserveB - (post?.reserveB ?? 0n) : 0n),
        ],
      };
    }
    case 'invokeHostFunction':
      return invokeHostFunctionDetails(body.invokeHostFunctionOp(), ctx);
    case 'extendFootprintTtl':
      return { extend_to: body.extendFootprintTtlOp().extendTo() };
    case 'restoreFootprint':
      return {};
    default:
      return {};
  }
}

/**
 * Amount the source sent in a strict-receive path payment: what the first hop
 * took from the source. With no offers claimed (a direct payment in one asset)
 * it equals the destination amount.
 */
function sourceAmountStrictReceive(
  success: xdr.PathPaymentStrictReceiveResultSuccess,
  sendAsset: xdr.Asset,
  destAmount: xdr.Int64
): bigint {
  const offers = success.offers();
  if (offers.length === 0) return BigInt(destAmount.toString());
  const sendKey = sendAsset.toXDR('base64');
  let total = 0n;
  for (const atom of offers) {
    const kind = atom.switch().name;
    const claim = kind === 'claimAtomTypeV0' ? atom.v0()
      : kind === 'claimAtomTypeOrderBook' ? atom.orderBook()
      : atom.liquidityPool();
    // The source's asset is what the claimed offer bought.
    if (claim.assetBought().toXDR('base64') === sendKey) total += BigInt(claim.amountBought().toString());
  }
  return total;
}

function revokeSponsorshipDetails(op: xdr.RevokeSponsorshipOp): Record<string, unknown> {
  if (op.switch().name === 'revokeSponsorshipSigner') {
    const s = op.signer();
    return { signer_account_id: accountId(s.accountId()), signer_key: signerKey(s.signerKey()) };
  }
  const key = op.ledgerKey();
  switch (key.switch().name) {
    case 'account':
      return { account_id: accountId(key.account().accountId()) };
    case 'claimableBalance':
      return { claimable_balance_id: claimableBalanceId(key.claimableBalance().balanceId()) };
    case 'data':
      return { data_account_id: accountId(key.data().accountId()), data_name: key.data().dataName().toString() };
    case 'offer':
      return { offer_id: key.offer().offerId().toString() };
    case 'trustline': {
      const t = key.trustLine();
      const asset = t.asset();
      if (asset.switch().name === 'assetTypePoolShare') {
        return { trustline_account_id: accountId(t.accountId()), trustline_liquidity_pool_id: poolId(asset.liquidityPoolId()) };
      }
      return { trustline_account_id: accountId(t.accountId()), trustline_asset: canonicalAsset(asset as unknown as xdr.Asset) };
    }
    case 'liquidityPool':
      return { liquidity_pool_id: poolId(key.liquidityPool().liquidityPoolId()) };
    default:
      return {};
  }
}

function invokeHostFunctionDetails(op: xdr.InvokeHostFunctionOp, ctx: OperationContext): Record<string, unknown> {
  const fn = op.hostFunction();
  // Horizon always sends these keys: null and "" when they do not apply.
  const out: Record<string, unknown> = {
    // Horizon prints the Go enum value's name, prefix and all.
    function: `HostFunctionType${hostFunctionTypeName(fn.switch().name)}`,
    parameters: null,
    address: '',
    salt: '',
  };
  switch (fn.switch().name) {
    case 'hostFunctionTypeInvokeContract': {
      const args = fn.invokeContract();
      const params = [
        xdr.ScVal.scvAddress(args.contractAddress()),
        xdr.ScVal.scvSymbol(args.functionName()),
        ...args.args(),
      ];
      out.parameters = serializeParameters(params);
      break;
    }
    case 'hostFunctionTypeCreateContract':
    case 'hostFunctionTypeCreateContractV2': {
      const args = fn.switch().name === 'hostFunctionTypeCreateContract' ? fn.createContract() : fn.createContractV2();
      const preimage = args.contractIdPreimage();
      if (preimage.switch().name === 'contractIdPreimageFromAddress') {
        const from = preimage.fromAddress();
        out.address = scAddress(xdr.ScVal.scvAddress(from.address())) ?? '';
        out.salt = BigInt(`0x${Buffer.from(from.salt() as unknown as Buffer).toString('hex')}`).toString();
      }
      // CreateContractV2 carries constructor arguments (possibly none: []);
      // the original CreateContract has none and stays null.
      if (fn.switch().name === 'hostFunctionTypeCreateContractV2') {
        out.parameters = serializeParameters(fn.createContractV2().constructorArgs());
      }
      break;
    }
    default:
      break;
  }
  const changes = assetBalanceChanges(ctx.events, ctx.passphrase);
  out.asset_balance_changes = changes.length > 0 ? changes : null;
  return out;
}

function hostFunctionTypeName(name: string): string {
  // hostFunctionTypeInvokeContract -> HostFunctionTypeInvokeContract
  return name.charAt(0).toUpperCase() + name.slice(1);
}

// ─── transactions and ledgers ────────────────────────────────────────────────

function envelopesOf(meta: xdr.LedgerCloseMeta): xdr.TransactionEnvelope[] {
  if (meta.switch() === 0) return meta.v0().txSet().txes();
  const set = meta.switch() === 1 ? meta.v1().txSet() : meta.v2().txSet();
  const out: xdr.TransactionEnvelope[] = [];
  for (const phase of set.v1TxSet().phases()) {
    if (phase.switch() === 0) {
      for (const component of phase.v0Components()) out.push(...component.txsMaybeDiscountedFee().txes());
    } else {
      for (const stage of phase.parallelTxsComponent().executionStages()) {
        for (const cluster of stage) out.push(...cluster);
      }
    }
  }
  return out;
}

type ResultMeta = xdr.TransactionResultMeta | xdr.TransactionResultMetaV1;

function processingOf(meta: xdr.LedgerCloseMeta): ResultMeta[] {
  if (meta.switch() === 0) return meta.v0().txProcessing();
  if (meta.switch() === 1) return meta.v1().txProcessing();
  return meta.v2().txProcessing();
}

function headerOf(meta: xdr.LedgerCloseMeta): xdr.LedgerHeader {
  if (meta.switch() === 0) return meta.v0().ledgerHeader().header();
  if (meta.switch() === 1) return meta.v1().ledgerHeader().header();
  return meta.v2().ledgerHeader().header();
}

function operationMetaOf(applied: xdr.TransactionMeta): { changes: xdr.LedgerEntryChange[]; events: xdr.ContractEvent[] }[] {
  switch (applied.switch()) {
    case 0:
      return applied.operations().map(op => ({ changes: op.changes(), events: [] }));
    case 1:
      return applied.v1().operations().map(op => ({ changes: op.changes(), events: [] }));
    case 2:
      return applied.v2().operations().map(op => ({ changes: op.changes(), events: [] }));
    case 3: {
      const v3 = applied.v3();
      const sorobanEvents = v3.sorobanMeta()?.events() ?? [];
      return v3.operations().map((op, i) => ({ changes: op.changes(), events: i === 0 ? sorobanEvents : [] }));
    }
    default:
      return applied.v4().operations().map(op => ({ changes: op.changes(), events: op.events() }));
  }
}

function isSuccessful(result: xdr.TransactionResult): boolean {
  const code = result.result().switch().name;
  return code === 'txSuccess' || code === 'txFeeBumpInnerSuccess';
}

function operationResults(result: xdr.TransactionResult): xdr.OperationResult[] {
  const inner = result.result();
  if (inner.switch().name === 'txFeeBumpInnerSuccess' || inner.switch().name === 'txFeeBumpInnerFailed') {
    return inner.innerResultPair().result().result().results() ?? [];
  }
  return inner.results() ?? [];
}

/** Decode one `getLedgers` record into Horizon-shaped ledger, transaction and operation records. */
export function decodeRpcLedger(record: RpcLedgerRecord, passphrase: string): DecodedLedger {
  const meta = xdr.LedgerCloseMeta.fromXDR(record.metadataXdr, 'base64');
  const header = headerOf(meta);
  const sequence = header.ledgerSeq();
  if (sequence !== record.sequence) {
    throw new Error(`getLedgers returned metadata for ledger ${sequence} in the record for ${record.sequence}`);
  }
  const createdAt = closeTimeIso(BigInt(header.scpValue().closeTime().toString()));

  const envelopes = new Map<string, xdr.TransactionEnvelope>();
  for (const envelope of envelopesOf(meta)) {
    const tx = TransactionBuilder.fromXDR(envelope, passphrase);
    envelopes.set(tx.hash().toString('hex'), envelope);
  }

  const transactions: HorizonTransaction[] = [];
  const operations: HorizonOperation[] = [];
  let failed = 0;

  processingOf(meta).forEach((processing, position) => {
    const pair = processing.result();
    const hash = pair.transactionHash().toString('hex');
    const result = pair.result();
    if (!isSuccessful(result)) {
      failed += 1;
      return;
    }
    const envelope = envelopes.get(hash);
    if (!envelope) throw new Error(`Ledger ${sequence} has no envelope for transaction ${hash}`);

    const txOrder = position + 1;
    const inner = envelope.switch().name === 'envelopeTypeTxFeeBump'
      ? envelope.feeBump().tx().innerTx().v1().tx()
      : envelope.switch().name === 'envelopeTypeTx'
        ? envelope.v1().tx()
        : null;
    const v0 = inner ? null : envelope.v0().tx();
    const txSource: xdr.MuxedAccount = inner
      ? inner.sourceAccount()
      : xdr.MuxedAccount.keyTypeEd25519(v0!.sourceAccountEd25519());
    const ops = inner ? inner.operations() : v0!.operations();
    const memo = inner ? inner.memo() : v0!.memo();
    const seqNum = inner ? inner.seqNum() : v0!.seqNum();

    const memoType = { memoNone: 'none', memoText: 'text', memoId: 'id', memoHash: 'hash', memoReturn: 'return' }[memo.switch().name] ?? 'none';
    let memoValue: string | undefined;
    if (memoType === 'text') {
      const text = memo.text();
      memoValue = Buffer.isBuffer(text) ? text.toString('utf8') : String(text);
    } else if (memoType === 'id') memoValue = memo.id().toString();
    else if (memoType === 'hash') memoValue = memo.hash().toString('base64');
    else if (memoType === 'return') memoValue = memo.retHash().toString('base64');

    transactions.push({
      id: hash,
      paging_token: toid(sequence, txOrder, 0),
      successful: true,
      hash,
      ledger: sequence,
      created_at: createdAt,
      ...muxed(txSource, 'source_account'),
      source_account_sequence: seqNum.toString(),
      fee_charged: result.feeCharged().toString(),
      operation_count: ops.length,
      memo_type: memoType,
      ...(memoValue === undefined ? {} : { memo: memoValue }),
    } as unknown as HorizonTransaction);

    const results = operationResults(result);
    const opMeta = operationMetaOf(processing.txApplyProcessing());
    ops.forEach((op, index) => {
      const ctx: OperationContext = {
        ledger: sequence,
        txOrder,
        index,
        txHash: hash,
        txSource,
        createdAt,
        allOps: ops,
        opResult: results[index],
        changes: opMeta[index]?.changes ?? [],
        events: opMeta[index]?.events ?? [],
        passphrase,
      };
      const [type, typeI] = TYPE_NAMES[op.body().switch().name] ?? ['unknown', -1];
      const id = toid(sequence, txOrder, index + 1);
      const sponsor = operationSponsor(op, ctx.changes);
      operations.push({
        id,
        paging_token: id,
        transaction_successful: true,
        ...muxed(opSource(op, ctx), 'source_account'),
        type,
        type_i: typeI,
        created_at: createdAt,
        transaction_hash: hash,
        ...(sponsor ? { sponsor } : {}),
        ...operationDetails(op, ctx),
      } as unknown as HorizonOperation);
    });
  });

  return {
    ledger: {
      sequence,
      closed_at: createdAt,
      successful_transaction_count: transactions.length,
      failed_transaction_count: failed,
      operation_count: operations.length,
      base_fee_in_stroops: header.baseFee(),
      base_reserve_in_stroops: header.baseReserve(),
    },
    transactions,
    operations,
  };
}

// ─── the RPC client ──────────────────────────────────────────────────────────

export interface RpcLedgerSourceOptions {
  rpcUrl: string;
  networkPassphrase: string;
  /** Ledgers fetched per `getLedgers` call; the indexer asks for them one at a time but caches ahead. */
  batchSize?: number;
  call?: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
}

interface GetLedgersResult {
  ledgers: RpcLedgerRecord[];
  latestLedger: number;
  oldestLedger: number;
}

/**
 * A ledger source backed by Soroban RPC. `getLedger` fetches the requested
 * ledger and the next `batchSize - 1` in one call and keeps them, because the
 * forward loop asks for consecutive ledgers.
 */
export class RpcLedgerSource {
  private readonly batchSize: number;
  private readonly cache = new Map<number, RpcLedgerRecord>();
  private readonly call: <T>(method: string, params: Record<string, unknown>) => Promise<T>;

  constructor(private readonly options: RpcLedgerSourceOptions) {
    this.batchSize = Math.max(1, Math.min(options.batchSize ?? 10, 200));
    this.call = options.call ?? (async <T>(method: string, params: Record<string, unknown>) => {
      const response = await fetch(options.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Soroban RPC ${method} returned HTTP ${response.status}`);
      const body = (await response.json()) as { result?: T; error?: { message: string } };
      if (body.error) throw new Error(`Soroban RPC error in ${method}: ${body.error.message}`);
      return body.result as T;
    });
  }

  async getLatestLedgerSequence(): Promise<number> {
    const result = await this.call<{ sequence: number }>('getLatestLedger', {});
    return result.sequence;
  }

  async getLedger(sequence: number): Promise<DecodedLedger> {
    let record = this.cache.get(sequence);
    if (!record) {
      const result = await this.call<GetLedgersResult>('getLedgers', {
        startLedger: sequence,
        pagination: { limit: this.batchSize },
      });
      for (const ledger of result.ledgers) this.cache.set(ledger.sequence, ledger);
      record = this.cache.get(sequence);
      if (!record) {
        throw new Error(
          `Soroban RPC has no ledger ${sequence} (it serves ${result.oldestLedger}–${result.latestLedger})`
        );
      }
    }
    // Keep only ledgers at or after this one: the loop does not go back.
    for (const key of this.cache.keys()) if (key <= sequence) this.cache.delete(key);
    return decodeRpcLedger(record, this.options.networkPassphrase);
  }
}
