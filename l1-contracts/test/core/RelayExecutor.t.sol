// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {RelayCall} from "@core/RelayLib.sol";
import {Test} from "forge-std/Test.sol";

contract RelayExecutorTest is Test {
  uint64 internal constant DEADLINE = 1000;

  RelayExecutor internal executor;
  RelayCall[] internal calls;

  function setUp() public {
    executor = new RelayExecutor(IRollup(address(0)));
    RelayCall storage c = calls.push();
    c.prefix = hex"01020304";
    c.request.selector = 0x01020304;
    c.request.calldataHash = Hash.sha256ToField(c.prefix);
    c.request.deadline = DEADLINE;
    vm.warp(DEADLINE);
  }

  function test_revertsOnMismatchedCalldata() public {
    calls[0].prefix = hex"02";
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.CalldataMismatch.selector, 0));
    executor.executeBatch(calls);
  }

  function test_revertsOnMismatchedSelector() public {
    calls[0].request.selector = 0x01020305;
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.SelectorMismatch.selector, 0));
    executor.executeBatch(calls);
  }

  function test_revertsOnPrefixShorterThanSelector() public {
    calls[0].prefix = hex"0102";
    calls[0].request.selector = 0x01020000;
    calls[0].request.calldataHash = Hash.sha256ToField(calls[0].prefix);
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.SelectorMismatch.selector, 0));
    executor.executeBatch(calls);
  }

  function test_revertsAfterDeadline() public {
    vm.warp(DEADLINE + 1);
    vm.expectRevert(abi.encodeWithSelector(IRelayExecutor.Expired.selector, 0));
    executor.executeBatch(calls);
  }
}
