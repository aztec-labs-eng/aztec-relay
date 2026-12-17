// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {RelayCall} from "@core/RelayLib.sol";
import {Test, Vm} from "forge-std/Test.sol";

contract RecordingTarget {
  bytes public lastCall;

  fallback() external {
    lastCall = msg.data;
  }
}

contract ReenteringTarget {
  bytes public call;
  bytes public result;

  function setCall(bytes calldata _call) external {
    call = _call;
  }

  fallback() external {
    (, result) = msg.sender.call(call);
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
    relayCall.request.maxAztecPerGas = 1e18;
    vm.recordLogs();
    uint256 payment = executor.execute(relayCall);
    Vm.Log[] memory logs = vm.getRecordedLogs();
    uint256 gasUsed = abi.decode(logs[0].data, (uint256));
    (address relayer, uint96 gasPayment) = executor.receipts(_id());
    assertGt(gasUsed, 0);
    assertEq(payment, gasUsed * 7e12);
    assertEq(relayer, address(this));
    assertEq(gasPayment, payment);
  }

  function test_revertsOnARequestThatAlreadyRan() public {
    executor.execute(relayCall);
    vm.startPrank(makeAddr("other relayer"));
    vm.expectRevert(IRelayExecutor.AlreadyExecuted.selector);
    executor.execute(relayCall);
    vm.expectRevert(IRelayExecutor.AlreadyExecuted.selector);
    executor.executeWithoutReceipt(relayCall);
  }

  function test_aTargetCannotRunItsOwnRequestDuringTheCall() public {
    ReenteringTarget reentering = new ReenteringTarget();
    relayCall.request.target = address(reentering);
    bytes[2] memory calls =
      [abi.encodeCall(executor.execute, (relayCall)), abi.encodeCall(executor.executeWithoutReceipt, (relayCall))];
    for (uint256 i = 0; i < calls.length; i++) {
      reentering.setCall(calls[i]);
      executor.executeWithoutReceipt(relayCall);
      assertEq(reentering.result(), abi.encodeWithSelector(IRelayExecutor.InsufficientGas.selector));
    }
  }

  function test_executeWithoutReceiptRecordsNoReceipt() public {
    vm.fee(7);
    relayCall.request.maxAztecPerGas = 1e18;
    vm.expectEmit(true, false, false, false, address(executor));
    emit IRelayExecutor.CallExecuted(_id(), 0);
    uint256 payment = executor.executeWithoutReceipt(relayCall);
    (address relayer,) = executor.receipts(_id());
    assertGt(payment, 0);
    assertEq(relayer, address(0));
  }

  function _id() internal view returns (bytes32) {
    return Hash.sha256ToField(abi.encode(relayCall.request));
  }
}
