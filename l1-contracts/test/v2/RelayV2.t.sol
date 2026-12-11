// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {RelayCall, RelayLib, RelayRequest} from "@core/RelayLib.sol";
import {RelayExecutorV2} from "@v2/RelayExecutorV2.sol";
import {RelayLibV2} from "@v2/RelayLibV2.sol";
import {RelayVaultV2} from "@v2/RelayVaultV2.sol";
import {OperatorPayee, RelayV2Base, Sink} from "@test/v2/RelayV2Base.sol";

contract RelayV2Test is RelayV2Base {
  function _one9() internal returns (Run memory r, ClaimArgs memory c, uint256[] memory positions) {
    r = _execV2(9, 0);
    (c, positions) = _claimArgs(r, 7, 1);
  }

  function _total(Run memory r) internal pure returns (uint256 t) {
    for (uint256 i = 0; i < r.out.length; i++) {
      t += r.out[i].owed;
    }
  }

  function _fees(Run memory r) internal view returns (uint256 f) {
    for (uint256 i = 0; i < r.out.length; i++) {
      f += r.out[i].tip * vaultV2.SETTLE_FEE_BPS() / 10_000;
    }
  }

  function _seqOfReq(RelayRequest memory q) internal view returns (uint256) {
    return seqOf[Hash.sha256ToField(abi.encode(q))];
  }

  function test_settleCreditsThePayeeTheSettlerAndTheRemainder() public {
    (Run memory r, ClaimArgs memory c,) = _one9();
    uint256 rem;
    for (uint256 i = 0; i < r.out.length; i++) {
      assertTrue(r.out[i].success);
      assertGt(r.out[i].tip, 0);
      rem += r.out[i].remainder;
    }
    address settler = makeAddr("settler");
    uint256 inVault = aztec.balanceOf(address(vaultV2));
    vm.prank(settler);
    uint256 fees = vaultV2.settle(c.apps, c.groups);
    assertEq(fees, _fees(r));
    assertGt(fees, 0);
    assertEq(vaultV2.balances(address(payee)), _total(r) - fees);
    assertEq(vaultV2.balances(settler), fees);
    assertEq(vaultV2.remainders(c.apps[0]), rem);
    assertEq(aztec.balanceOf(address(vaultV2)), inVault);
    assertEq(executorV2.roots(address(payee), r.position), RelayLibV2.batchCommit(r.root, r.executedAt));
    for (uint256 i = 0; i < r.out.length; i++) {
      assertTrue(vaultV2.isSpent(seqOf[r.out[i].id]));
      assertFalse(vaultV2.isRefunded(seqOf[r.out[i].id]));
    }
  }

  function test_anOperatorWithdrawsAnyAmountToAnyAddress() public {
    (Run memory r, ClaimArgs memory c,) = _one9();
    vaultV2.settle(c.apps, c.groups);
    uint256 total = vaultV2.balances(address(payee));
    assertEq(total, _total(r) - _fees(r));
    address stranger = makeAddr("stranger");
    vm.prank(stranger);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.InsufficientBalance.selector, 1, 0));
    vaultV2.withdraw(1, stranger);
    vm.prank(stranger);
    vm.expectRevert(OperatorPayee.NotOperator.selector);
    payee.withdraw(1, stranger);
    vm.prank(operator);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.InsufficientBalance.selector, total + 1, total));
    payee.withdraw(total + 1, operator);
    vm.prank(operator);
    vm.expectRevert(RelayVaultV2.ZeroAddress.selector);
    payee.withdraw(1, address(0));
    address to = makeAddr("operator funds");
    vm.prank(operator);
    payee.withdraw(total / 3, to);
    assertEq(aztec.balanceOf(to), total / 3);
    vm.warp(block.timestamp + 400 days);
    vm.prank(operator);
    payee.withdraw(total - total / 3, to);
    assertEq(aztec.balanceOf(to), total);
    assertEq(vaultV2.balances(address(payee)), 0);
    uint256 fees = vaultV2.balances(address(this));
    vaultV2.withdraw(fees, to);
    assertEq(aztec.balanceOf(to), total + fees);
  }

  function test_settleClosesOneDayAfterTheBatchRan() public {
    (Run memory r, ClaimArgs memory c,) = _one9();
    uint256 snap = vm.snapshotState();
    vm.warp(r.executedAt + vaultV2.SETTLE_WINDOW());
    vaultV2.settle(c.apps, c.groups);
    vm.revertToState(snap);
    vm.warp(r.executedAt + vaultV2.SETTLE_WINDOW() + 1);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.SettleClosed.selector, 0));
    vaultV2.settle(c.apps, c.groups);
  }

  function test_theExecutorKeepsARootForTheWholeSettleWindow() public {
    RingWriter w = new RingWriter(executorV2);
    uint256 size = executorV2.RING();
    for (uint256 i = 0; i < size; i++) {
      w.run();
    }
    uint256 firstAt = vm.getBlockTimestamp();
    (uint256 next,) = executorV2.cursor(address(w));
    assertEq(next, 0);
    uint256 freeAt = firstAt + executorV2.MIN_ROOT_AGE();
    vm.expectRevert(abi.encodeWithSelector(RelayExecutorV2.RingFull.selector, 0, freeAt));
    w.run();
    assertGe(executorV2.MIN_ROOT_AGE(), vaultV2.SETTLE_WINDOW());
    vm.warp(freeAt);
    vm.expectRevert(abi.encodeWithSelector(RelayExecutorV2.RingFull.selector, 0, freeAt));
    w.run();
    vm.warp(freeAt + 1);
    w.run();
    (next,) = executorV2.cursor(address(w));
    assertEq(next, 1);
  }

  function test_anOperatorGrowsItsRingIntoFreshSlots() public {
    RingWriter w = new RingWriter(executorV2);
    for (uint256 i = 0; i < 5; i++) {
      w.run();
    }
    vm.expectRevert(abi.encodeWithSelector(RelayExecutorV2.BadRingSize.selector, 1024));
    w.grow(1024);
    w.grow(2048);
    (uint256 next, uint256 size) = executorV2.cursor(address(w));
    assertEq(next, 1024);
    assertEq(size, 2048);
    for (uint256 i = 0; i < 1024; i++) {
      w.run();
    }
    (next,) = executorV2.cursor(address(w));
    assertEq(next, 0);
    vm.expectRevert(abi.encodeWithSelector(RelayExecutorV2.BadRingSize.selector, (uint256(1) << 16) + 1));
    w.grow((uint256(1) << 16) + 1);
    vm.prank(makeAddr("stranger"));
    vm.expectRevert(OperatorPayee.NotOperator.selector);
    payee.grow(4096);
    vm.prank(operator);
    payee.grow(4096);
    (, size) = executorV2.cursor(address(payee));
    assertEq(size, 4096);
  }

  function test_aSettleFeeAboveTheCapAndAShortRootAgeAreRefused() public {
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.FeeTooHigh.selector, 1001));
    new RelayVaultV2(executorV2, LEDGER_V2, 1 days, 1001);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.RootAgeTooShort.selector, executorV2.MIN_ROOT_AGE(), 2 days));
    new RelayVaultV2(executorV2, LEDGER_V2, 2 days, 200);
  }

  function test_aLatencyTipIsPaidOnlyBeforeItsDeadline() public {
    LatencyTarget t = new LatencyTarget();
    RelayCall[] memory calls = new RelayCall[](2);
    for (uint256 i = 0; i < 2; i++) {
      RelayRequest memory q;
      q.app = bytes32(uint256(0xa99));
      q.target = address(t);
      q.selector = uint32(LatencyTarget.ping.selector);
      q.argsHash = Hash.sha256ToField("");
      q.gasLimit = 50_000;
      q.maxAztecPerGas = 1;
      q.relayTip = 1000;
      q.deadline = uint64(block.timestamp + 1 hours);
      q.latencyTip = 500;
      q.latencyDeadline = uint64(i == 0 ? block.timestamp : block.timestamp - 1);
      q.salt = bytes32(i);
      calls[i].request = q;
    }
    LatencyRunner runner = new LatencyRunner(executorV2);
    RelayExecutorV2.Outcome[] memory out = runner.run(calls);
    assertEq(out[0].tip, 1500);
    assertEq(out[1].tip, 1000);
    assertEq(out[0].owed + out[0].remainder, 50_000 + 1000 + 500);
    assertEq(out[1].owed + out[1].remainder, 50_000 + 1000 + 500);
    assertEq(out[0].remainder, 50_000 - (out[0].owed - out[0].tip));
    assertEq(out[1].remainder, 50_000 - (out[1].owed - out[1].tip) + 500);
  }

  function test_aForgedAmountIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    bytes memory items = c.groups[0].batches;
    items[34 + 40] = bytes1(uint8(items[34 + 40]) ^ 1);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_aForgedSuccessFlagIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    bytes memory items = c.groups[0].batches;
    items[34 + 69] = bytes1(0);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.FailedCall.selector, 0, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_aWrongPayeeIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    bytes memory b = c.groups[0].batches;
    bytes20 thief = bytes20(address(this));
    for (uint256 i = 0; i < 20; i++) {
      b[i] = thief[i];
    }
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    vaultV2.settle(c.apps, c.groups);
  }

  function test_aForgedTipIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    bytes memory b = c.groups[0].batches;
    b[34 + 68] = bytes1(uint8(b[34 + 68]) ^ 1);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    vaultV2.settle(c.apps, c.groups);
  }

  function test_aForgedSequenceNumberIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    bytes memory b = c.groups[0].batches;
    b[34 + 80] = bytes1(uint8(b[34 + 80]) ^ 1);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.OutboxProof.selector, 0));
    vaultV2.settle(c.apps, c.groups);
  }

  function test_aWrongAppIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    c.apps[0] = bytes32(uint256(0xbad));
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_aReplayPaysNothing() public {
    (Run memory r, ClaimArgs memory c,) = _one9();
    _claimAs(c.payee, c.apps, c.groups);
    uint256 paid = vaultV2.balances(address(payee));
    uint256 rem = vaultV2.remainders(c.apps[0]);
    assertEq(paid + vaultV2.balances(address(this)), _total(r));
    address copier = makeAddr("copier");
    vm.prank(copier);
    assertEq(vaultV2.settle(c.apps, c.groups), 0);
    assertEq(vaultV2.balances(copier), 0);
    assertEq(vaultV2.balances(address(payee)), paid);
    assertEq(vaultV2.remainders(c.apps[0]), rem);
  }

  function test_aSettleSkipsSpentItemsAndPaysTheNewOnes() public {
    Run[] memory rs = new Run[](2);
    uint256[][] memory ps = new uint256[][](2);
    uint256[] memory all = _positions(4, 7, 11);
    bytes32[] memory ids = new bytes32[](4);
    for (uint256 bi = 0; bi < 2; bi++) {
      rs[bi] = _execV2(2, bi);
      ps[bi] = new uint256[](2);
      for (uint256 i = 0; i < 2; i++) {
        ps[bi][i] = all[bi * 2 + i];
        ids[bi * 2 + i] = rs[bi].out[i].id;
      }
    }
    Tree memory ot = _outboxTree(ids, all, 7);
    _mockEpochRoot(ot.nodes[1]);
    Run[] memory firstOnly = new Run[](1);
    firstOnly[0] = rs[0];
    uint256[][] memory p0 = new uint256[][](1);
    p0[0] = ps[0];
    ClaimArgs memory c0 = _claimRuns(firstOnly, ot, p0, EPOCH);
    ClaimArgs memory c = _claimRuns(rs, ot, ps, EPOCH);
    address searcher = makeAddr("searcher");
    vm.prank(searcher);
    assertEq(vaultV2.settle(c0.apps, c0.groups), _fees(rs[0]));
    vm.prank(operator);
    assertEq(vaultV2.settle(c.apps, c.groups), _fees(rs[1]));
    assertEq(vaultV2.balances(operator), _fees(rs[1]));
    assertEq(vaultV2.balances(address(payee)), _total(rs[0]) + _total(rs[1]) - _fees(rs[0]) - _fees(rs[1]));
  }

  function test_aStaleRingPositionIsRejected() public {
    (Run memory r, ClaimArgs memory c,) = _one9();
    vm.store(
      address(executorV2),
      keccak256(abi.encode(r.position, keccak256(abi.encode(address(payee), uint256(1))))),
      bytes32(uint256(1))
    );
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_crossEpochProofReuseIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    vm.mockCall(
      outbox,
      abi.encodeWithSelector(IOutbox.getRootData.selector, Epoch.wrap(EPOCH + 1), uint256(CHECKPOINTS)),
      abi.encode(bytes32(uint256(0x1234)))
    );
    c.groups[0].epoch = EPOCH + 1;
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.OutboxProof.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_anUnprovenEpochIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    vm.mockCall(
      outbox,
      abi.encodeWithSelector(IOutbox.getRootData.selector, Epoch.wrap(EPOCH + 2), uint256(CHECKPOINTS)),
      abi.encode(bytes32(0))
    );
    c.groups[0].epoch = EPOCH + 2;
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownEpochRoot.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_aDuplicatedItemIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    RelayVaultV2.Group memory g = c.groups[0];
    bytes memory b = g.batches;
    uint256 count = (uint256(uint8(b[31])) << 8) | uint8(b[32]);
    bytes memory header = _slice(b, 0, 34);
    header[31] = bytes1(uint8((count + 1) >> 8));
    header[32] = bytes1(uint8(count + 1));
    g.batches = bytes.concat(header, _slice(b, 34, 34 + 81), _slice(b, 34, b.length));
    g.outboxOrder = bytes.concat(abi.encodePacked(uint16(0)), g.outboxOrder);
    vm.expectRevert();
    _claimAs(c.payee, c.apps, c.groups);
  }

  function _singlePath(Tree memory t, uint256 index) internal pure returns (bytes32[] memory path) {
    path = new bytes32[](t.depth);
    uint256 g = (uint256(1) << t.depth) + index;
    for (uint256 d = 0; d < t.depth; d++) {
      path[d] = t.nodes[g ^ 1];
      g >>= 1;
    }
  }

  function _refundSetup()
    internal
    returns (Run memory r, ClaimArgs memory c, uint256[] memory positions, Tree memory ot)
  {
    (r, c, positions) = _one9();
    bytes32[] memory ids = new bytes32[](r.out.length);
    for (uint256 i = 0; i < r.out.length; i++) {
      ids[i] = r.out[i].id;
    }
    ot = _outboxTree(ids, positions, 7);
    vm.warp(block.timestamp + 2 days);
  }

  function test_refundAfterClaimIsRejected() public {
    (Run memory r, ClaimArgs memory c, uint256[] memory positions) = _one9();
    vaultV2.settle(c.apps, c.groups);
    Tree memory ot = _outboxTree(_ids(r), positions, 7);
    vm.warp(block.timestamp + 2 days);
    RelayRequest memory req = r.calls[0].request;
    uint256 seq = _seqOfReq(req);
    bytes32[] memory path = _singlePath(ot, positions[0]);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.AlreadySpent.selector, seq));
    vaultV2.refund(req, seq, EPOCH, CHECKPOINTS, positions[0], path);
  }

  function test_settleAfterRefundIsRejected() public {
    (Run memory r, ClaimArgs memory c, uint256[] memory positions, Tree memory ot) = _refundSetup();
    RelayRequest memory req = r.calls[3].request;
    bytes32[] memory path = _singlePath(ot, positions[3]);
    uint256 before = vaultV2.remainders(req.app);
    vaultV2.refund(req, _seqOfReq(req), EPOCH, CHECKPOINTS, positions[3], path);
    assertEq(vaultV2.remainders(req.app) - before, uint256(req.gasLimit) * req.maxAztecPerGas + req.relayTip);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.SettleClosed.selector, 0));
    vaultV2.settle(c.apps, c.groups);
    vm.warp(r.executedAt);
    vaultV2.settle(c.apps, c.groups);
    uint256 owed;
    for (uint256 i = 0; i < r.out.length; i++) {
      if (i != 3) owed += r.out[i].owed - r.out[i].tip * vaultV2.SETTLE_FEE_BPS() / 10_000;
    }
    assertEq(vaultV2.balances(address(payee)), owed);
    assertTrue(vaultV2.isRefunded(_seqOfReq(req)));
  }

  function _ids(Run memory r) internal pure returns (bytes32[] memory ids) {
    ids = new bytes32[](r.out.length);
    for (uint256 i = 0; i < r.out.length; i++) {
      ids[i] = r.out[i].id;
    }
  }

  function test_refundBeforeTheWindowIsRejected() public {
    (Run memory r,, uint256[] memory positions) = _one9();
    bytes32[] memory ids = new bytes32[](r.out.length);
    for (uint256 i = 0; i < r.out.length; i++) {
      ids[i] = r.out[i].id;
    }
    Tree memory ot = _outboxTree(ids, positions, 7);
    uint256 seq = _seqOfReq(r.calls[0].request);
    bytes32[] memory path = _singlePath(ot, positions[0]);
    vm.expectRevert(RelayVaultV2.RefundTooEarly.selector);
    vaultV2.refund(r.calls[0].request, seq, EPOCH, CHECKPOINTS, positions[0], path);
  }

  function test_aRefundWithAnotherRequestsPathIsRejected() public {
    (Run memory r,, uint256[] memory positions, Tree memory ot) = _refundSetup();
    uint256 seq = _seqOfReq(r.calls[0].request);
    bytes32[] memory path = _singlePath(ot, positions[1]);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.OutboxProof.selector, 0));
    vaultV2.refund(r.calls[0].request, seq, EPOCH, CHECKPOINTS, positions[1], path);
  }

  function test_aFailedCallIsRecordedButCannotBeClaimed() public {
    RelayCall[] memory calls = _calls(3, 0);
    calls[1] = _call(address(sink), Sink.fail.selector, abi.encode(uint256(1)), 1);
    Run memory r = _execCalls(calls);
    assertTrue(r.out[0].success);
    assertFalse(r.out[1].success);
    assertEq(r.out[1].status, 0);
    assertGt(r.out[1].owed, 0);
    (ClaimArgs memory c,) = _claimArgs(r, 7, 3);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.FailedCall.selector, 0, 1));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_multiproofMatchesSinglePathsOnAnUnbalancedTree() public {
    bytes32 a = bytes32(uint256(0xa));
    bytes32 b = bytes32(uint256(0xb));
    bytes32 c = bytes32(uint256(0xc));
    bytes32 d = bytes32(uint256(0xd));
    bytes32 n2 = _pairSha(a, b);
    bytes32 n6 = _pairSha(c, d);
    bytes32 n3 = _pairSha(n6, bytes32(uint256(0xe)));
    bytes32 rootV = _pairSha(n2, n3);
    bytes32[] memory p = new bytes32[](2);
    p[0] = d;
    p[1] = bytes32(uint256(0xe));
    bytes32[] memory p2 = new bytes32[](1);
    p2[0] = n2;
    bytes32[] memory pc = new bytes32[](3);
    pc[0] = d;
    pc[1] = bytes32(uint256(0xe));
    pc[2] = n2;
    assertEq(mp.single(c, 4, pc), rootV);
    uint256[] memory gs = new uint256[](3);
    bytes32[] memory hs = new bytes32[](3);
    gs[0] = 12;
    hs[0] = c;
    gs[1] = 5;
    hs[1] = b;
    gs[2] = 4;
    hs[2] = a;
    bytes32[] memory nodes = new bytes32[](2);
    nodes[0] = d;
    nodes[1] = bytes32(uint256(0xe));
    assertEq(mp.root(gs, hs, nodes, true), rootV);
    p;
    p2;
  }

  function test_multiproofRejectsUnsortedExtraAndAncestorLeaves() public {
    bytes32 a = bytes32(uint256(0xa));
    bytes32 b = bytes32(uint256(0xb));
    uint256[] memory gs = new uint256[](2);
    bytes32[] memory hs = new bytes32[](2);
    gs[0] = 2;
    gs[1] = 3;
    hs[0] = a;
    hs[1] = b;
    vm.expectRevert(RelayLibV2.BadMultiproof.selector);
    mp.root(gs, hs, new bytes32[](0), false);
    gs[0] = 3;
    gs[1] = 2;
    hs[0] = b;
    hs[1] = a;
    bytes32[] memory extra = new bytes32[](1);
    vm.expectRevert(RelayLibV2.BadMultiproof.selector);
    mp.root(gs, hs, extra, false);
    gs[0] = 4;
    gs[1] = 2;
    bytes32[] memory one = new bytes32[](1);
    one[0] = b;
    vm.expectRevert(RelayLibV2.BadMultiproof.selector);
    mp.root(gs, hs, one, false);
  }

  function testFuzz_multiproofMatchesTheTree(uint256 seed, uint8 depthIn, bool sha) public {
    uint256 depth = 1 + uint256(depthIn) % 8;
    uint256 width = uint256(1) << depth;
    Tree memory t;
    t.depth = depth;
    t.nodes = new bytes32[](2 * width);
    for (uint256 i = 0; i < width; i++) {
      t.nodes[width + i] = bytes32(uint256(keccak256(abi.encode(seed, i))) >> 8);
    }
    for (uint256 g = width - 1; g >= 1; g--) {
      t.nodes[g] =
        sha ? _pairSha(t.nodes[2 * g], t.nodes[2 * g + 1]) : keccak256(abi.encode(t.nodes[2 * g], t.nodes[2 * g + 1]));
    }
    uint256 n;
    uint256[] memory pick = new uint256[](width);
    for (uint256 i = width; i > 0; i--) {
      if (uint256(keccak256(abi.encode(seed, "pick", i))) % 3 == 0) pick[n++] = width + i - 1;
    }
    if (n == 0) pick[n++] = width;
    uint256[] memory gs = new uint256[](n);
    bytes32[] memory hs = new bytes32[](n);
    for (uint256 i = 0; i < n; i++) {
      gs[i] = pick[i];
      hs[i] = t.nodes[pick[i]];
    }
    bytes32[] memory nodes = _proofNodes(t, gs);
    assertEq(mp.root(gs, hs, nodes, sha), t.nodes[1]);
    hs[0] = bytes32(uint256(hs[0]) ^ 1);
    assertTrue(mp.root(gs, hs, nodes, sha) != t.nodes[1]);
  }

  function test_aGroupSpansSeveralBatchesOfOneEpoch() public {
    Run[] memory rs = new Run[](3);
    uint256[][] memory ps = new uint256[][](3);
    uint256[] memory all = _positions(6, 7, 3);
    bytes32[] memory ids = new bytes32[](6);
    uint256 owed;
    for (uint256 b = 0; b < 3; b++) {
      rs[b] = _execV2(2, b);
      ps[b] = new uint256[](2);
      for (uint256 i = 0; i < 2; i++) {
        ps[b][i] = all[b * 2 + i];
        ids[b * 2 + i] = rs[b].out[i].id;
        owed += rs[b].out[i].owed;
      }
      vm.warp(block.timestamp + 1 minutes);
    }
    Tree memory ot = _outboxTree(ids, all, 7);
    _mockEpochRoot(ot.nodes[1]);
    ClaimArgs memory c = _claimRuns(rs, ot, ps, EPOCH);
    uint256 fees;
    for (uint256 b = 0; b < 3; b++) {
      fees += _fees(rs[b]);
    }
    assertEq(vaultV2.settle(c.apps, c.groups), fees);
    assertEq(vaultV2.balances(c.payee), owed - fees);
    for (uint256 i = 0; i < 6; i++) {
      assertTrue(vaultV2.isSpent(seqOf[ids[i]]));
    }
    assertEq(_claimAs(c.payee, c.apps, c.groups), 0);
    assertEq(vaultV2.balances(c.payee), owed - fees);
  }

  function test_aGroupWithOneBadBatchIsRejected() public {
    Run[] memory rs = new Run[](2);
    uint256[][] memory ps = new uint256[][](2);
    uint256[] memory all = _positions(4, 7, 4);
    bytes32[] memory ids = new bytes32[](4);
    for (uint256 bi = 0; bi < 2; bi++) {
      rs[bi] = _execV2(2, bi);
      ps[bi] = new uint256[](2);
      for (uint256 i = 0; i < 2; i++) {
        ps[bi][i] = all[bi * 2 + i];
        ids[bi * 2 + i] = rs[bi].out[i].id;
      }
    }
    Tree memory ot = _outboxTree(ids, all, 7);
    _mockEpochRoot(ot.nodes[1]);
    ClaimArgs memory c = _claimRuns(rs, ot, ps, EPOCH);
    bytes memory b = c.groups[0].batches;
    uint256 second = 34 + 2 * 81 + uint8(b[33]) * 32;
    b[second + 34 + 40] = bytes1(uint8(b[second + 34 + 40]) ^ 1);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_refundIsRecordedApartFromClaims() public {
    (Run memory r, ClaimArgs memory c, uint256[] memory positions, Tree memory ot) = _refundSetup();
    vaultV2.refund(
      r.calls[3].request, _seqOfReq(r.calls[3].request), EPOCH, CHECKPOINTS, positions[3], _singlePath(ot, positions[3])
    );
    uint256 seq = _seqOfReq(r.calls[3].request);
    assertTrue(vaultV2.isRefunded(seq));
    assertTrue(vaultV2.isSpent(seq));
    assertFalse(vaultV2.isRefunded(_seqOfReq(r.calls[0].request)));
    assertFalse(vaultV2.isSpent(_seqOfReq(r.calls[0].request)));
    c;
  }

  function test_aBadGroupIsRejected() public {
    (, ClaimArgs memory c,) = _one9();
    c.groups[0].batches[22] = bytes1(uint8(17));
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.BadGroup.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_aCompactCallWithAnUnknownAppIndexIsRejected() public {
    bytes memory data = _compactOf(_calls(2, 0));
    data[1 + 32 + 1 + 24] = bytes1(uint8(3));
    vm.prank(operator, operator);
    vm.expectRevert(abi.encodeWithSelector(RelayExecutorV2.BadCompact.selector, 0));
    payee.executeCompact(data);
  }

  function test_aChangedCompactRequestCannotBeClaimed() public {
    RelayCall[] memory calls = _calls(3, 0);
    bytes memory data = _compactOf(calls);
    data[1 + 32 + 1 + 24 + 2 + 4 + 8] = bytes1(uint8(data[1 + 32 + 1 + 24 + 2 + 4 + 8]) ^ 1);
    vm.prank(operator, operator);
    (bytes32 root, uint256 position, bytes memory out) = payee.executeCompact(data);
    Run memory r = _runOf(calls, abi.encode(root, position, out));
    r.executedAt = vm.getBlockTimestamp();
    _assignSeqs(r.out);
    uint256[] memory positions = _positions(3, 7, 9);
    bytes32[] memory ids = new bytes32[](3);
    for (uint256 i = 0; i < 3; i++) {
      ids[i] = r.out[i].id;
    }
    Tree memory ot = _outboxTree(ids, positions, 7);
    _mockEpochRoot(ot.nodes[1]);
    ClaimArgs memory c = _claimIn(r, ot, positions);
    vm.expectRevert(abi.encodeWithSelector(RelayVaultV2.UnknownBatch.selector, 0));
    _claimAs(c.payee, c.apps, c.groups);
  }

  function test_aCompactBatchSettles() public {
    Run memory r = _execV2Compact(4, 0);
    for (uint256 i = 0; i < r.out.length; i++) {
      assertEq(r.out[i].status, 1);
      assertEq(r.out[i].id, Hash.sha256ToField(abi.encode(r.calls[i].request)));
    }
    (ClaimArgs memory c,) = _claimArgs(r, 7, 5);
    uint256 fees = vaultV2.settle(c.apps, c.groups);
    assertEq(fees, _fees(r));
    assertEq(vaultV2.balances(address(payee)), _total(r) - fees);
  }

  function _slice(bytes memory b, uint256 from, uint256 to) internal pure returns (bytes memory out) {
    out = new bytes(to - from);
    for (uint256 i = from; i < to; i++) {
      out[i - from] = b[i];
    }
  }
}

contract RingWriter {
  RelayExecutorV2 internal immutable EXECUTOR;

  constructor(RelayExecutorV2 executor) {
    EXECUTOR = executor;
  }

  function run() external {
    RelayCall[] memory calls = new RelayCall[](1);
    calls[0].request.app = bytes32(uint256(1));
    calls[0].request.target = address(this);
    calls[0].request.selector = uint32(this.noop.selector);
    calls[0].request.argsHash = Hash.sha256ToField("");
    calls[0].request.gasLimit = 10_000;
    calls[0].request.deadline = uint64(block.timestamp);
    EXECUTOR.executeBatch(calls);
  }

  function grow(uint256 size) external {
    EXECUTOR.grow(size);
  }

  function noop() external pure {}
}

contract LatencyTarget {
  function ping() external pure {}
}

contract LatencyRunner {
  RelayExecutorV2 internal immutable EXECUTOR;

  constructor(RelayExecutorV2 executor) {
    EXECUTOR = executor;
  }

  function run(RelayCall[] memory calls) external returns (RelayExecutorV2.Outcome[] memory out) {
    (,, out) = EXECUTOR.executeBatch(calls);
  }
}
