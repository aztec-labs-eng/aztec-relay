// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {EthPerFeeAssetE12} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayCall, RelayLib, RelayRequest} from "@core/RelayLib.sol";

contract RelayExecutor is IRelayExecutor {
  uint256 internal constant CALL_GAS_BUFFER = 10_000;

  IRollup public immutable ROLLUP;

  mapping(address relayer => mapping(uint256 slot => bytes32 receipt)) public receipts;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  function executeBatch(RelayCall[] calldata _calls, uint256 _slot)
    external
    returns (bytes32 root, uint256[] memory gasUsed, uint256 batch)
  {
    (root, gasUsed, batch) = execute(_calls);
    receipts[msg.sender][_slot] = RelayLib.receipt(root, batch);
    emit BatchExecuted(msg.sender, _slot, root, batch);
  }

  function execute(RelayCall[] calldata _calls) public returns (bytes32 root, uint256[] memory gasUsed, uint256 batch) {
    uint256 n = _calls.length;
    require(n > 0, EmptyBatch());
    bytes32[] memory leaves = new bytes32[](n);
    gasUsed = new uint256[](n);
    for (uint256 i = 0; i < n; i++) {
      RelayCall calldata c = _calls[i];
      RelayRequest calldata request = c.request;
      require(block.timestamp <= request.deadline, Expired(i));
      // The executor derives the id itself, so a receipt or `CallExecuted` of an id means that request's call ran.
      require(Hash.sha256ToField(c.args) == request.argsHash, ArgsMismatch(i));
      bytes32 id = RelayLib.requestId(request);
      bytes memory data = bytes.concat(bytes4(request.selector), c.args);
      if (request.hasPrecondition) {
        // The request is preconditioned, so we append the precondition message Outbox witness.
        data = bytes.concat(data, RelayLib.witnessArgs(c.args.length, c.preconditionWitness));
      }
      address target = request.target;
      uint256 gasLimit = request.gasLimit;
      require(gasleft() >= gasLimit * 64 / 63 + CALL_GAS_BUFFER, InsufficientGas(i));
      uint256 before = gasleft();
      bool ok;
      assembly ("memory-safe") {
        ok := call(gasLimit, target, 0, add(data, 0x20), mload(data), 0, 0)
      }
      uint256 left = gasleft();
      require(ok, CallFailed(i));
      gasUsed[i] = before > left ? before - left : 0;
      leaves[i] = RelayLib.receiptLeaf(id, gasUsed[i]);
      emit CallExecuted(id, gasUsed[i]);
    }
    root = RelayLib.merkleRoot(leaves);
    batch = RelayLib.packBatch(block.basefee, EthPerFeeAssetE12.unwrap(ROLLUP.getEthPerFeeAsset()));
  }
}
