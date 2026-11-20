use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    hash::sha256_to_field,
    traits::ToField,
    utils::field::field_from_bytes_32_trunc,
};

pub global RELAY_CALLDATA_FIELDS_512: u32 = 17;
pub global RELAY_PAYLOAD_FIELDS: u32 = 8;

global BYTES_PER_FIELD: u32 = 31;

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

pub fn hash_calldata<let N: u32>(calldata: [Field; N], len: u32) -> Field {
    let mut bytes = [0; N * BYTES_PER_FIELD];
    for i in 0..N {
        let chunk: [u8; BYTES_PER_FIELD] = calldata[i].to_be_bytes();
        for j in 0..BYTES_PER_FIELD {
            bytes[i * BYTES_PER_FIELD + j] = chunk[j];
        }
    }
    field_from_bytes_32_trunc(sha256::sha256_var(bytes, len))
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
