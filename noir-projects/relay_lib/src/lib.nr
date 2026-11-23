use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    hash::sha256_to_field,
    traits::{Deserialize, Serialize, ToField},
    utils::field::field_from_bytes_32_trunc,
};
use std::hash::sha256_compression;

global BYTES_PER_FIELD: u32 = 31;
global SHA256_BLOCK_BYTES: u32 = 64;
global SHA256_INITIAL_STATE: [u32; 8] =
    [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

// The arguments of a request other than its calldata, in the order that a relayer reads them from the tx.
#[derive(Deserialize, Serialize)]
pub struct RelayParams {
    pub target: EthAddress,
    pub calldata_len: u32,
    pub precondition_message: Option<Field>,
    pub precondition_message_tx: Option<Field>,
    pub gas: u64,
    pub max_aztec_per_gas: u128,
    pub tip: u128,
    pub deadline: u64,
    pub salt: Field,
}

pub struct RelayRequest {
    pub app: AztecAddress,
    pub target: EthAddress,
    pub calldata_hash: Field,
    pub gas: u64,
    pub max_aztec_per_gas: u128,
    pub tip: u128,
    pub deadline: u64,
    pub salt: Field,
}

impl RelayRequest {
    pub fn id(self) -> Field {
        sha256_to_field(to_words([
            self.app.to_field(),
            self.target.to_field(),
            self.calldata_hash,
            self.gas as Field,
            self.max_aztec_per_gas as Field,
            self.tip as Field,
            self.deadline as Field,
            self.salt,
        ]))
    }

    pub fn max_cost(self) -> u128 {
        (self.gas as u128) * self.max_aztec_per_gas + self.tip
    }
}

// The sha256 of the first `len` bytes of `calldata`, which holds 31 bytes per field. The fields after those bytes are
// not read.
pub fn hash_calldata<let N: u32>(calldata: [Field; N], len: u32) -> Field {
    assert(len <= N * BYTES_PER_FIELD);
    // sha256 ends the message with a 0x80 byte and zeros. The byte is byte `end` of chunk `last_chunk`, which is the
    // extra chunk when the calldata is full. `terminated` is that chunk with the byte in place and zeros after it.
    let chunks = calldata.concat([0]);
    let last_chunk = len / BYTES_PER_FIELD;
    let end = len % BYTES_PER_FIELD;
    let last_bytes: [u8; BYTES_PER_FIELD] = chunks[last_chunk].to_be_bytes();
    let mut terminated = 0;
    for j in 0..BYTES_PER_FIELD {
        let byte = if j < end {
            last_bytes[j]
        } else if j == end {
            0x80
        } else {
            0
        };
        terminated = terminated * 256 + byte as Field;
    }

    let mut padded = [0; (N + 1) * BYTES_PER_FIELD + SHA256_BLOCK_BYTES];
    for i in 0..N + 1 {
        let chunk = if i < last_chunk {
            chunks[i]
        } else if i == last_chunk {
            terminated
        } else {
            0
        };
        let bytes: [u8; BYTES_PER_FIELD] = chunk.to_be_bytes();
        for j in 0..BYTES_PER_FIELD {
            padded[i * BYTES_PER_FIELD + j] = bytes[j];
        }
    }

    // The last block ends with the length in bits. Its last 8 bytes are zero in `padded`, and the length fits the
    // last word. The loop runs over every block that a full calldata needs, and keeps the state after the last one.
    let last_block = (len + 8) / SHA256_BLOCK_BYTES;
    let mut state = SHA256_INITIAL_STATE;
    let mut digest = state;
    for block in 0..(N * BYTES_PER_FIELD + 8) / SHA256_BLOCK_BYTES + 1 {
        let mut words = [0; 16];
        for word in 0..16 {
            let at = block * SHA256_BLOCK_BYTES + word * 4;
            words[word] = (padded[at] as u32) * 16777216
                + (padded[at + 1] as u32) * 65536
                + (padded[at + 2] as u32) * 256
                + (padded[at + 3] as u32);
        }
        if block == last_block {
            words[15] = 8 * len;
        }
        state = sha256_compression(words, state);
        if block == last_block {
            digest = state;
        }
    }

    let mut hash = [0; 32];
    for i in 0..8 {
        let word: [u8; 4] = (digest[i] as Field).to_be_bytes();
        for j in 0..4 {
            hash[i * 4 + j] = word[j];
        }
    }
    field_from_bytes_32_trunc(hash)
}

pub fn credit_content(app: AztecAddress, amount: u128) -> Field {
    sha256_to_field(to_words([app.to_field(), amount as Field]))
}

fn to_words<let N: u32>(fields: [Field; N]) -> [u8; N * 32] {
    let mut bytes = [0; N * 32];
    for i in 0..N {
        let word: [u8; 32] = fields[i].to_be_bytes();
        for j in 0..32 {
            bytes[i * 32 + j] = word[j];
        }
    }
    bytes
}
