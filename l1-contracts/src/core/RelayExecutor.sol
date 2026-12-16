// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {EthPerFeeAssetE12} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayCall, RelayLib, RelayReceipt, RelayRequest} from "@core/RelayLib.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";

contract RelayExecutor is IRelayExecutor {
  uint256 internal constant CALL_GAS_BUFFER = 10_000;

  IRollup public immutable ROLLUP;

  mapping(address relayer => mapping(bytes32 requestId => RelayReceipt)) public receipts;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  // `execute` stores the receipt for a later `claim`. `executeAndClaim` pays at once and needs no stored receipt.
  function execute(RelayCall calldata _call) external returns (RelayReceipt memory receipt) {
    bytes32 id;
    (id, receipt) = _execute(_call);
    receipts[msg.sender][id] = receipt;
  }

  function executeWithoutReceipt(RelayCall calldata _call) external returns (RelayReceipt memory receipt) {
    (, receipt) = _execute(_call);
  }

  function _execute(RelayCall calldata _call) internal returns (bytes32 id, RelayReceipt memory receipt) {
    RelayRequest calldata request = _call.request;
    require(block.timestamp <= request.deadline, Expired());
    // The executor derives the id itself, so a receipt or `CallExecuted` of an id means that request's call ran.
    require(Hash.sha256ToField(_call.args) == request.argsHash, ArgsMismatch());
    id = RelayLib.requestId(request);
    bytes memory data = bytes.concat(bytes4(request.selector), _call.args);
    if (request.hasPrecondition) {
      // The request is preconditioned, so we append the precondition message Outbox witness.
      data = bytes.concat(data, RelayLib.witnessArgs(_call.args.length, _call.preconditionWitness));
    }
    address target = request.target;
    uint256 gasLimit = request.gasLimit;
    require(gasleft() >= gasLimit * 64 / 63 + CALL_GAS_BUFFER, InsufficientGas());
    uint256 before = gasleft();
    bool ok;
    assembly ("memory-safe") {
      ok := call(gasLimit, target, 0, add(data, 0x20), mload(data), 0, 0)
    }
    uint256 left = gasleft();
    require(ok, CallFailed());
    receipt = RelayReceipt({
      gasUsed: SafeCast.toUint64(before - left),
      baseFee: SafeCast.toUint96(block.basefee),
      ethPerFeeAsset: SafeCast.toUint96(EthPerFeeAssetE12.unwrap(ROLLUP.getEthPerFeeAsset()))
    });
    emit CallExecuted(id, receipt.gasUsed);
  }
}
