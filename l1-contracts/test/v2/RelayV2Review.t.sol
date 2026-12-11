// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {RelayCall} from "@core/RelayLib.sol";
import {RelayExecutorV2} from "@v2/RelayExecutorV2.sol";
import {RelayVaultV2} from "@v2/RelayVaultV2.sol";
import {RelayV2Base, Sink} from "@test/v2/RelayV2Base.sol";

contract NonceTarget {
  error BadNonce(uint256 expected, uint256 got);

  mapping(address sender => uint256 nonce) public nonces;

  function run(address sender, uint256 nonce) external {
    require(nonces[sender] == nonce, BadNonce(nonces[sender], nonce));
    nonces[sender] = nonce + 1;
  }
}

contract RefusingTarget {
  bytes32 internal immutable REFUSE;
  bool internal immutable REVERTS;

  constructor(bytes32 refuse, bool reverts) {
    REFUSE = refuse;
    REVERTS = reverts;
  }

  function run(uint256) external view {
    bytes32 refuse = REFUSE;
    bool reverts = REVERTS;
    assembly ("memory-safe") {
      mstore(0, refuse)
      if reverts { revert(0, 32) }
      return(0, 32)
    }
  }
}

contract RingWiper {
  function wipe(RelayExecutorV2 executor, RelayCall[] calldata dummy, uint256 n) external {
    for (uint256 i = 0; i < n; i++) {
      executor.executeBatch(dummy);
    }
  }
}

contract Nester {
  function run(RelayExecutorV2 executor, RelayCall[] calldata inner) external {
    executor.executeBatch(inner);
  }
}

contract RelayV2ReviewTest is RelayV2Base {
  address internal thief = makeAddr("thief");

  function _dummy() internal view returns (RelayCall[] memory dummy) {
    dummy = new RelayCall[](1);
    dummy[0] = _call(address(sink), Sink.run.selector, abi.encode(uint256(0xd)), 0xd);
    dummy[0].request.gasLimit = 30_000;
    dummy[0].request.maxAztecPerGas = 0;
    dummy[0].request.relayTip = 0;
    dummy[0].request.app = bytes32(uint256(0x07e4));
    dummy[0].request.deadline = type(uint64).max;
  }

  function _one(RelayCall memory c) internal pure returns (RelayCall[] memory calls) {
    calls = new RelayCall[](1);
    calls[0] = c;
  }

  function _runAs(address caller, RelayCall[] memory calls) internal returns (Run memory r) {
    r.calls = calls;
    vm.prank(caller, caller);
    (r.root, r.position, r.out) = executorV2.executeBatch(calls);
    r.executedAt = vm.getBlockTimestamp();
    _assignSeqs(r.out);
  }

  function _claimFor(address who, Run memory r, uint256 seed) internal returns (ClaimArgs memory c) {
    payeeOverride = who;
    (c,) = _claimArgs(r, 5, seed);
    payeeOverride = address(0);
  }

  function test_aReplayOfAnExecutedRequestFailsAndEarnsNothing() public {
    NonceTarget t = new NonceTarget();
    RelayCall[] memory calls =
      _one(_call(address(t), NonceTarget.run.selector, abi.encode(address(0xacc), uint256(0)), 1));
    address relayer = makeAddr("relayer");
    Run memory first = _runAs(relayer, calls);
    assertEq(first.out[0].status, 1);
    Run memory replay = _runAs(thief, calls);
    assertEq(replay.out[0].status, 0);

    ClaimArgs memory stolen = _claimFor(thief, replay, 1);
    vm.prank(thief);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.FailedCall.selector, 0, 0));
    vaultV2.settle(stolen.apps, stolen.groups);

    ClaimArgs memory c = _claimFor(relayer, first, 1);
    vm.prank(relayer);
    vaultV2.settle(c.apps, c.groups);
    assertEq(vaultV2.balances(relayer), first.out[0].owed);
    assertEq(vaultV2.balances(thief), 0);
  }

  function test_anotherPayeesBatchesLeaveTheRingAlone() public {
    Run memory r = _execV2(2, 0);
    (ClaimArgs memory c,) = _claimArgs(r, 5, 2);
    RingWiper wiper = new RingWiper();
    RelayCall[] memory dummy = _dummy();
    vm.prank(thief);
    wiper.wipe(executorV2, dummy, executorV2.RING());
    vaultV2.settle(c.apps, c.groups);
    assertTrue(vaultV2.isSpent(seqOf[r.out[0].id]));
  }

  function test_aNestedBatchFailsOnlyItsOwnCall() public {
    Nester nester = new Nester();
    bytes memory args = abi.encode(executorV2, _dummy());
    RelayCall[] memory calls = new RelayCall[](2);
    calls[0] = _call(address(nester), Nester.run.selector, args, 1);
    calls[0].request.gasLimit = 5_000_000;
    calls[1] = _call(address(sink), Sink.run.selector, abi.encode(uint256(2)), 2);
    Run memory r = _execCalls(calls);
    assertEq(r.out[0].status, 0);
    assertEq(r.out[1].status, 1);
    assertEq(sink.runs(0xd), 0);
  }

  function test_aRefusalThatRevertsFailsOnlyItsCall() public {
    RefusingTarget t = new RefusingTarget(executorV2.REFUSE(), true);
    RelayCall[] memory calls = new RelayCall[](2);
    calls[0] = _call(address(t), RefusingTarget.run.selector, abi.encode(uint256(1)), 1);
    calls[1] = _call(address(sink), Sink.run.selector, abi.encode(uint256(2)), 2);
    Run memory r = _execCalls(calls);
    assertEq(r.out[0].status, 0);
    assertEq(r.out[1].status, 1);
  }

  function test_aReturnedRefusalRevertsTheBatch() public {
    RefusingTarget t = new RefusingTarget(executorV2.REFUSE(), false);
    RelayCall[] memory calls = new RelayCall[](2);
    calls[0] = _call(address(sink), Sink.run.selector, abi.encode(uint256(1)), 1);
    calls[1] = _call(address(t), RefusingTarget.run.selector, abi.encode(uint256(2)), 2);
    vm.prank(operator, operator);
    vm.expectRevert(abi.encodeWithSelector(RelayExecutorV2.CallRefused.selector, 1));
    payee.executeBatch(calls);
  }

  function test_aRequestOf2pow96OrMoreIsRefused() public {
    RelayCall[] memory calls = _calls(1, 0);
    calls[0].request.relayTip = uint128(1 << 96);
    vm.prank(operator, operator);
    vm.expectRevert(abi.encodeWithSelector(RelayExecutorV2.AmountTooLarge.selector, 0));
    payee.executeBatch(calls);
  }

  function test_aFailedCallThroughThePayeeHasStatus2AndIsNotPaid() public {
    bytes memory args = abi.encode(address(sink), abi.encodeCall(Sink.fail, (uint256(1))));
    RelayCall[] memory calls = new RelayCall[](2);
    calls[0] = _call(address(payee), payee.forward.selector, args, 1);
    calls[1] = _call(address(sink), Sink.run.selector, abi.encode(uint256(2)), 2);
    Run memory r = _execCalls(calls);
    assertEq(r.out[0].status, 2);
    assertEq(r.out[1].status, 1);
    (ClaimArgs memory c,) = _claimArgs(r, 5, 3);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.FailedCall.selector, 0, 1));
    vaultV2.settle(c.apps, c.groups);
  }

  function test_aForgedStatusIsRejected() public {
    RelayCall[] memory calls = _calls(2, 0);
    calls[1] = _call(address(sink), Sink.fail.selector, abi.encode(uint256(1)), 1);
    Run memory r = _execCalls(calls);
    assertEq(r.out[1].status, 0);
    r.out[1].status = 1;
    (ClaimArgs memory c,) = _claimArgs(r, 5, 4);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    vaultV2.settle(c.apps, c.groups);
  }

  function test_aCopiedSettleDoesNotRevertTheOperatorsSettle() public {
    Run memory r = _execV2(2, 0);
    (ClaimArgs memory c,) = _claimArgs(r, 5, 5);
    address searcher = makeAddr("searcher");
    vm.prank(searcher);
    uint256 fees = vaultV2.settle(c.apps, c.groups);
    assertGt(fees, 0);
    assertEq(vaultV2.balances(searcher), fees);
    uint256 before = vaultV2.balances(address(payee));
    assertEq(before, r.out[0].owed + r.out[1].owed - fees);
    vm.prank(operator);
    assertEq(payee.settle(c.apps, c.groups), 0);
    assertEq(vaultV2.balances(address(payee)), before);
  }

  function test_aPayeeCanMakeItsBatchesSettleOnlyThroughItself() public {
    vm.prank(operator);
    payee.settleOnlyBySelf();
    assertTrue(executorV2.selfSettled(address(payee)));
    Run memory r = _execV2(2, 0);
    (ClaimArgs memory c,) = _claimArgs(r, 5, 6);
    vm.prank(thief);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.SelfSettled.selector, 0));
    vaultV2.settle(c.apps, c.groups);
    vm.prank(operator);
    payee.settle(c.apps, c.groups);
    assertEq(vaultV2.balances(address(payee)), r.out[0].owed + r.out[1].owed);
  }

  function test_aDepositAndAPushedRemainderAreSentToTheLedger() public {
    aztec.mint(address(this), 5 ether);
    aztec.approve(address(vaultV2), 5 ether);
    vaultV2.deposit(APP, 5 ether);
    assertEq(inbox.count(), 1);
    Run memory r = _execV2(2, 0);
    (ClaimArgs memory c,) = _claimArgs(r, 5, 7);
    vaultV2.settle(c.apps, c.groups);
    uint256 rem = vaultV2.remainders(APP);
    assertGt(rem, 0);
    vaultV2.pushRemainder(APP);
    assertEq(vaultV2.remainders(APP), 0);
    assertEq(inbox.contents(1), Hash.sha256ToField(abi.encode(APP, rem)));
    vm.expectRevert(RelayVaultV2.NothingToPush.selector);
    vaultV2.pushRemainder(APP);
  }
}
