import { Fr } from '@aztec-labs/aztec.js/fields';

const BYTES_PER_FIELD = 31;
// The ledger has one request function per size: `request_relay_<size>_fields`.
export const RELAY_ARGS_SIZES = [16, 32, 64, 128, 256, 512, 1024, 2048] as const;
export type RelayArgsSize = (typeof RELAY_ARGS_SIZES)[number];

// Pads the arguments to the smallest size that holds them.
export function packArgs(args: Buffer): Fr[] {
  const size = RELAY_ARGS_SIZES.find(size => args.length <= size * BYTES_PER_FIELD);
  if (size === undefined) {
    const capacity = RELAY_ARGS_SIZES.at(-1)! * BYTES_PER_FIELD;
    throw new Error(`Relay arguments are ${args.length} bytes (max ${capacity}).`);
  }
  const padded = Buffer.concat([args, Buffer.alloc(size * BYTES_PER_FIELD - args.length)]);
  return Array.from({ length: size }, (_, i) =>
    Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), padded.subarray(i * BYTES_PER_FIELD, (i + 1) * BYTES_PER_FIELD)])),
  );
}

// Reads only the fields that hold `length` bytes.
export function unpackArgs(fields: Fr[], length: number): Buffer {
  if (length > fields.length * BYTES_PER_FIELD) {
    throw new Error(`Relay arguments length ${length} exceeds the ${fields.length} fields that carry them.`);
  }
  const chunks = fields.slice(0, Math.ceil(length / BYTES_PER_FIELD)).map(field => {
    const bytes = field.toBuffer();
    if (bytes[0] !== 0) {
      throw new Error('Relay arguments field does not fit in 31 bytes.');
    }
    return bytes.subarray(1);
  });
  return Buffer.concat(chunks).subarray(0, length);
}
