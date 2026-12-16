// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {RelayCall, RelayReceipt} from "@core/RelayLib.sol";
import {Test} from "forge-std/Test.sol";

contract RecordingTarget {
  bytes public lastCall;

  fallback() external {
    lastCall = msg.data;
  }
}

contract RelayExecutorTest is Test {
  uint64 internal constant DEADLINE = 1000;
  uint32 internal constant SELECTOR = 0x01020304;

  RelayExecutor internal executor;
  RecordingTarget internal target;
  RelayCall internal relayCall;

  function setUp() public {
    address rollup = makeAddr("rollup");
    vm.etch(rollup, hex"00");
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getEthPerFeeAsset.selector), abi.encode(uint256(1)));
    executor = new RelayExecutor(IRollup(rollup));
    target = new RecordingTarget();
    RelayCall storage c = relayCall;
    c.args = abi.encode(uint256(7));
    c.preconditionWitness.epoch = Epoch.wrap(1);
    c.preconditionWitness.numCheckpointsInEpoch = 2;
    c.preconditionWitness.leafIndex = 3;
    c.preconditionWitness.path.push(bytes32(uint256(4)));
    c.preconditionWitness.path.push(bytes32(uint256(5)));
    c.request.target = address(target);
    c.request.selector = SELECTOR;
    c.request.argsHash = Hash.sha256ToField(c.args);
    c.request.gasLimit = 1_000_000;
    c.request.deadline = DEADLINE;
    vm.warp(DEADLINE);
  }

  function test_callsTheSelectorWithTheArgs() public {
    executor.execute(relayCall);
    assertEq(target.lastCall(), abi.encodeWithSelector(bytes4(SELECTOR), uint256(7)));
  }

  function test_appendsThePreconditionWitness() public {
    relayCall.request.hasPrecondition = true;
    executor.execute(relayCall);
    bytes32[] memory path = new bytes32[](2);
    path[0] = bytes32(uint256(4));
    path[1] = bytes32(uint256(5));
    assertEq(
      target.lastCall(), abi.encodeWithSelector(bytes4(SELECTOR), uint256(7), uint256(1), uint256(2), uint256(3), path)
    );
  }

  function test_revertsOnMismatchedArgs() public {
    relayCall.args = abi.encode(uint256(8));
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.ArgsMismatch.selector));
    executor.execute(relayCall);
  }

  function test_revertsAfterDeadline() public {
    vm.warp(DEADLINE + 1);
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.Expired.selector));
    executor.execute(relayCall);
  }

  function test_recordsTheReceiptForTheCaller() public {
    vm.fee(7);
    RelayReceipt memory receipt = executor.execute(relayCall);
    bytes32 id = Hash.sha256ToField(abi.encode(relayCall.request));
    (uint64 gasUsed, uint96 baseFee, uint96 ethPerFeeAsset) = executor.receipts(address(this), id);
    assertGt(receipt.gasUsed, 0);
    assertEq(receipt.baseFee, 7);
    assertEq(receipt.ethPerFeeAsset, 1);
    assertEq(gasUsed, receipt.gasUsed);
    assertEq(baseFee, receipt.baseFee);
    assertEq(ethPerFeeAsset, receipt.ethPerFeeAsset);
  }

  function test_executeWithoutReceiptRecordsNoReceipt() public {
    bytes32 id = Hash.sha256ToField(abi.encode(relayCall.request));
    vm.expectEmit(true, false, false, false, address(executor));
    emit IRelayExecutor.CallExecuted(id, 0);
    RelayReceipt memory receipt = executor.executeWithoutReceipt(relayCall);
    (uint64 gasUsed,,) = executor.receipts(address(this), id);
    assertGt(receipt.gasUsed, 0);
    assertEq(gasUsed, 0);
  }
}
