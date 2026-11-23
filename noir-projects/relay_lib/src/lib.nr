use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    hash::sha256_to_field,
    traits::{Deserialize, Serialize, ToField},
};

// The arguments of a request other than its calldata, in the order that a relayer reads them from the tx.
#[derive(Deserialize, Serialize)]
pub struct RelayParams {
    pub target: EthAddress,
    pub calldata_hash: Field,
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
