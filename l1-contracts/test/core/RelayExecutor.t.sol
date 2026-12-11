// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {RelayCall} from "@core/RelayLib.sol";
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
  RelayCall[] internal calls;

  function setUp() public {
    address rollup = makeAddr("rollup");
    vm.etch(rollup, hex"00");
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getEthPerFeeAsset.selector), abi.encode(uint256(1)));
    executor = new RelayExecutor(IRollup(rollup));
    target = new RecordingTarget();
    RelayCall storage c = calls.push();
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
    executor.executeBatch(calls, 0);
    assertEq(target.lastCall(), abi.encodeWithSelector(bytes4(SELECTOR), uint256(7)));
  }

  function test_appendsThePreconditionWitness() public {
    calls[0].request.hasPrecondition = true;
    executor.executeBatch(calls, 0);
    bytes32[] memory path = new bytes32[](2);
    path[0] = bytes32(uint256(4));
    path[1] = bytes32(uint256(5));
    assertEq(
      target.lastCall(), abi.encodeWithSelector(bytes4(SELECTOR), uint256(7), uint256(1), uint256(2), uint256(3), path)
    );
  }

  function test_storesTheReceiptInTheSlot() public {
    (bytes32 root,, uint256 batch) = executor.executeBatch(calls, 3);
    assertEq(executor.receipts(address(this), 3), keccak256(abi.encode(root, batch)));
    assertEq(executor.receipts(address(this), 0), bytes32(0));
  }

  function test_executeStoresNoReceipt() public {
    executor.execute(calls);
    assertEq(executor.receipts(address(this), 0), bytes32(0));
  }

  function test_revertsOnMismatchedArgs() public {
    calls[0].args = abi.encode(uint256(8));
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.ArgsMismatch.selector, 0));
    executor.executeBatch(calls, 0);
  }

  function test_revertsAfterDeadline() public {
    vm.warp(DEADLINE + 1);
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.Expired.selector, 0));
    executor.executeBatch(calls, 0);
  }
}
