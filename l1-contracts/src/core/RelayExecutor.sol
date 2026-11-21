// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {EthPerFeeAssetE12} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayCall, RelayLib} from "@core/RelayLib.sol";

contract RelayExecutor is IRelayExecutor {
  uint256 internal constant CALL_GAS_BUFFER = 10_000;

  IRollup public immutable ROLLUP;

  mapping(bytes32 batchKey => uint256 packed) public batches;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  function executeBatch(RelayCall[] calldata _calls)
    external
    returns (bytes32 root, uint256[] memory gasUsed, uint256 batch)
  {
    uint256 n = _calls.length;
    require(n > 0, EmptyBatch());
    bytes32[] memory leaves = new bytes32[](n);
    gasUsed = new uint256[](n);
    for (uint256 i = 0; i < n; i++) {
      RelayCall calldata c = _calls[i];
      require(block.timestamp <= c.deadline, Expired(i));
      bytes memory data = bytes.concat(c.prefix, c.suffix);
      require(gasleft() >= c.gasLimit * 64 / 63 + CALL_GAS_BUFFER, InsufficientGas(i));
      uint256 before = gasleft();
      (bool ok,) = c.target.call{gas: c.gasLimit}(data);
      uint256 left = gasleft();
      require(ok, CallFailed(i));
      gasUsed[i] = before > left ? before - left : 0;
      leaves[i] = RelayLib.receiptLeaf(c.requestId, c.target, Hash.sha256ToField(c.prefix), c.gasLimit, gasUsed[i]);
      emit CallExecuted(c.requestId, gasUsed[i]);
    }
    root = RelayLib.merkleRoot(leaves);
    batch = RelayLib.packBatch(block.timestamp, block.basefee, EthPerFeeAssetE12.unwrap(ROLLUP.getEthPerFeeAsset()));
    batches[RelayLib.batchKey(msg.sender, root)] = batch;
    emit BatchExecuted(msg.sender, root);
  }
}
