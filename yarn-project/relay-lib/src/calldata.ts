import { Fr } from '@aztec-labs/aztec.js/fields';

export const BYTES_PER_FIELD = 31;
export const RELAY_CALLDATA_FIELDS_512 = 17;

export function packCalldata(calldata: Buffer): Fr[] {
  const capacity = RELAY_CALLDATA_FIELDS_512 * BYTES_PER_FIELD;
  if (calldata.length > capacity) {
    throw new Error(`Relay calldata is ${calldata.length} bytes (max ${capacity}).`);
  }
  const padded = Buffer.concat([calldata, Buffer.alloc(capacity - calldata.length)]);
  return Array.from({ length: RELAY_CALLDATA_FIELDS_512 }, (_, i) =>
    Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), padded.subarray(i * BYTES_PER_FIELD, (i + 1) * BYTES_PER_FIELD)])),
  );
}

export function unpackCalldata(fields: Fr[], length: number): Buffer {
  if (length > fields.length * BYTES_PER_FIELD) {
    throw new Error(`Relay calldata length ${length} exceeds the ${fields.length} fields that carry it.`);
  }
  const chunks = fields.map(field => {
    const bytes = field.toBuffer();
    if (bytes[0] !== 0) {
      throw new Error('Relay calldata field does not fit in 31 bytes.');
    }
    return bytes.subarray(1);
  });
  return Buffer.concat(chunks).subarray(0, length);
}
