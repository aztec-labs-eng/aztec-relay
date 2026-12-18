use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    hash::sha256_to_field,
    traits::{Deserialize, Serialize, ToField},
};
use std::cmp::max;

global OVERHEAD_GAS: u128 = 74_000;
global CALL_ACCESS_GAS: u128 = 5_300;
global PRECONDITION_OVERHEAD_GAS: u128 = 12_700;
global OVERHEAD_GAS_PER_ARGS_BYTE: u128 = 17;
global FLOOR_GAS_PER_ARGS_BYTE: u128 = 40;

// The arguments of a request other than `args`, in the order that a relayer reads them from the tx.
#[derive(Deserialize, Serialize)]
pub struct RelayParams {
    pub target: EthAddress,
    pub selector: u32,
    pub args_hash: Field,
    pub args_len: u32,
    pub precondition_message: Option<Field>,
    pub precondition_message_tx: Option<Field>,
    pub gas_limit: u64,
    pub max_aztec_per_gas: u128,
    pub max_priority_aztec_per_gas: u128,
    pub relay_tip: u128,
    pub deadline: u64,
    pub latency_tip: u128,
    // TODO: Once prover node is refactored such that partial epoch proof submission and relaying of the preconditioned
    // relay requests can be done in one tx we can merge `latency_deadline` with `deadline`.
    pub latency_deadline: u64,
    pub salt: Field,
}

#[derive(Serialize)]
pub struct RelayRequest {
    pub app: AztecAddress,
    pub target: EthAddress,
    pub selector: u32,
    pub args_hash: Field,
    pub args_len: u32,
    pub has_precondition: bool,
    pub gas_limit: u64,
    pub max_aztec_per_gas: u128,
    pub max_priority_aztec_per_gas: u128,
    pub relay_tip: u128,
    pub deadline: u64,
    pub latency_tip: u128,
    pub latency_deadline: u64,
    pub salt: Field,
}

impl RelayRequest {
    pub fn id(self) -> Field {
        sha256_to_field(to_words(self.serialize()))
    }

    pub fn max_cost(self) -> u128 {
        self.max_paid_gas() * self.max_aztec_per_gas + self.relay_tip + self.latency_tip
    }

    fn max_paid_gas(self) -> u128 {
        let args_len = self.args_len as u128;
        let call_gas = self.gas_limit as u128 + CALL_ACCESS_GAS;
        let precondition_gas = if self.has_precondition {
            PRECONDITION_OVERHEAD_GAS
        } else {
            0
        };
        OVERHEAD_GAS
            + precondition_gas
            + max(
                call_gas + args_len * OVERHEAD_GAS_PER_ARGS_BYTE,
                args_len * FLOOR_GAS_PER_ARGS_BYTE,
            )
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
