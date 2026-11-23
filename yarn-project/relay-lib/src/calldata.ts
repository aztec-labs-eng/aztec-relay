import { Fr } from '@aztec-labs/aztec.js/fields';

const BYTES_PER_FIELD = 31;
// The ledger has one request function per size: `request_relay_<size>_fields`.
export const RELAY_CALLDATA_SIZES = [16, 32, 64, 128, 256, 512, 1024, 2048] as const;
export type RelayCalldataSize = (typeof RELAY_CALLDATA_SIZES)[number];

// Pads the calldata to the smallest size that holds it.
export function packCalldata(calldata: Buffer): Fr[] {
  const size = RELAY_CALLDATA_SIZES.find(size => calldata.length <= size * BYTES_PER_FIELD);
  if (size === undefined) {
    const capacity = RELAY_CALLDATA_SIZES.at(-1)! * BYTES_PER_FIELD;
    throw new Error(`Relay calldata is ${calldata.length} bytes (max ${capacity}).`);
  }
  const padded = Buffer.concat([calldata, Buffer.alloc(size * BYTES_PER_FIELD - calldata.length)]);
  return Array.from({ length: size }, (_, i) =>
    Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), padded.subarray(i * BYTES_PER_FIELD, (i + 1) * BYTES_PER_FIELD)])),
  );
}

// Reads only the fields that hold `length` bytes. RelayLedger.sol does not constrain the fields after them.
export function unpackCalldata(fields: Fr[], length: number): Buffer {
  if (length > fields.length * BYTES_PER_FIELD) {
    throw new Error(`Relay calldata length ${length} exceeds the ${fields.length} fields that carry it.`);
  }
  const chunks = fields.slice(0, Math.ceil(length / BYTES_PER_FIELD)).map(field => {
    const bytes = field.toBuffer();
    if (bytes[0] !== 0) {
      throw new Error('Relay calldata field does not fit in 31 bytes.');
    }
    return bytes.subarray(1);
  });
  return Buffer.concat(chunks).subarray(0, length);
}
