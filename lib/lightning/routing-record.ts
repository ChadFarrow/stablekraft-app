/**
 * The custom TLV records of a keysend: the routing record a feed gives a recipient (its
 * customKey/customValue, e.g. Alby 696969, Wavlake 16180339, Fountain 906608), plus the two records
 * the app writes itself (the boost message and the Podcasting 2.0 metadata).
 *
 * A routing record comes from the feed, so it is checked before it goes into a keysend: the key is
 * a TLV type number of 65536 or more (BOLT reserves the types below that) and at most 2^64 - 1, and
 * it is not a record that the wallet or the app writes itself. The value is a non-empty string with
 * no control characters and a sane length. A recipient whose record is refused is not paid at all:
 * sending without the record would credit the shared node's owner instead of the recipient's
 * account. Only a record with both a key and a value is checked; a lone key or value is not sent,
 * as before.
 */

/** The error for a row whose routing record is refused. Nothing is sent to that recipient. */
export const ROUTING_RECORD_REFUSED_ERROR =
  'The feed gives this recipient a payment record that is not valid; nothing was paid to this recipient.';

/** TLV record of the boost message (boostagram text). Written by the app only. */
export const BOOST_MESSAGE_RECORD = '34349334';
/** TLV record of the Podcasting 2.0 boost metadata (JSON). Written by the app only. */
export const BOOST_METADATA_RECORD = '7629169';
/** TLV record of the keysend preimage. Written by the wallet only. */
export const KEYSEND_PREIMAGE_RECORD = '5482373484';

const RESERVED_RECORDS = new Set([KEYSEND_PREIMAGE_RECORD, BOOST_MESSAGE_RECORD, BOOST_METADATA_RECORD]);

// BigInt() calls, not BigInt literals: the TypeScript target of this repo is below ES2020.
const MIN_CUSTOM_RECORD = BigInt(65536);
const MAX_RECORD = BigInt('18446744073709551615'); // 2^64 - 1
const MAX_VALUE_LENGTH = 1024;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export type RoutingRecordRefusal = 'key-format' | 'key-range' | 'key-reserved' | 'value-format';

export type RoutingRecordCheck =
  | { ok: true; key: string; value: string }
  | { ok: false; key: string; reason: RoutingRecordRefusal };

export function checkRoutingRecord(key: unknown, value: unknown): RoutingRecordCheck {
  const keyText = typeof key === 'string' || typeof key === 'number' ? String(key).trim() : '';
  if (!/^\d{1,20}$/.test(keyText)) return { ok: false, key: keyText, reason: 'key-format' };
  const type = BigInt(keyText);
  if (type < MIN_CUSTOM_RECORD || type > MAX_RECORD) return { ok: false, key: keyText, reason: 'key-range' };
  const canonical = type.toString();
  if (RESERVED_RECORDS.has(canonical)) return { ok: false, key: canonical, reason: 'key-reserved' };

  const valueText = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  if (valueText.length === 0 || valueText.length > MAX_VALUE_LENGTH || CONTROL_CHARACTERS.test(valueText)) {
    return { ok: false, key: canonical, reason: 'value-format' };
  }
  return { ok: true, key: canonical, value: valueText };
}

export type RoutingRecordsCheck =
  | { ok: true; records: Record<string, string> }
  | { ok: false; key: string; reason: RoutingRecordRefusal };

/** Check every record of a map; the first refusal refuses the whole map. */
export function checkRoutingRecords(records: unknown): RoutingRecordsCheck {
  const checked: Record<string, string> = {};
  if (records === undefined || records === null) return { ok: true, records: checked };
  if (typeof records !== 'object' || Array.isArray(records)) return { ok: false, key: '', reason: 'key-format' };
  for (const [key, value] of Object.entries(records as Record<string, unknown>)) {
    const check = checkRoutingRecord(key, value);
    if (!check.ok) return check;
    checked[check.key] = check.value;
  }
  return { ok: true, records: checked };
}

export type KeysendRecords =
  | { ok: true; customRecords: Record<string, string> }
  | { ok: false; key: string; reason: RoutingRecordRefusal };

/**
 * The customRecords of a keysend. Routing records (under `helipadMetadata.customRecords`) go in as
 * their own TLV entries, each one checked; then the app's own message and metadata records. The
 * metadata JSON leaves out the routing records and every undefined or null field.
 */
export function buildKeysendCustomRecords(helipadMetadata: unknown, message?: string): KeysendRecords {
  const { customRecords: routing, ...metadata } = (helipadMetadata as Record<string, unknown> | null | undefined) || {};
  const checked = checkRoutingRecords(routing);
  if (!checked.ok) return checked;

  const customRecords: Record<string, string> = { ...checked.records };
  if (message) customRecords[BOOST_MESSAGE_RECORD] = message;
  if (helipadMetadata) {
    try {
      const clean = Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined && value !== null));
      customRecords[BOOST_METADATA_RECORD] = JSON.stringify(clean);
    } catch {
      // Continue without the metadata record if the JSON fails.
    }
  }
  return { ok: true, customRecords };
}
