// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup, IRollupCore, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {IHaveVersion} from "@aztec/governance/interfaces/IRegistry.sol";
import {IRelayExecutor} from "@core/interfaces/IRelayExecutor.sol";
import {IRelayVault} from "@core/interfaces/IRelayVault.sol";
import {ProofTimestamper} from "@core/ProofTimestamper.sol";
import {RelayExecutor} from "@core/RelayExecutor.sol";
import {OutboxWitness, ProvenRequest, RelayCall, RelayLib, RelayRequest} from "@core/RelayLib.sol";
import {RelayVault} from "@core/RelayVault.sol";
import {ERC20} from "@oz/token/ERC20/ERC20.sol";
import {Test} from "forge-std/Test.sol";

contract TestToken is ERC20 {
  constructor() ERC20("Aztec", "AZTEC") {}

  function mint(address _to, uint256 _amount) external {
    _mint(_to, _amount);
  }
}

contract NoopTarget {
  fallback() external {}
}

contract RelayVaultTest is Test {
  bytes32 internal constant APP = bytes32(uint256(1));
  bytes32 internal constant OTHER_APP = bytes32(uint256(2));
  uint256 internal constant EPOCH = 2;
  uint256 internal constant FIRST_CHECKPOINT = 65;
  uint256 internal constant CHECKPOINT = FIRST_CHECKPOINT + 3;
  uint128 internal constant LATENCY_TIP = 5e18;

  address internal rollup = makeAddr("rollup");
  address internal relayer = makeAddr("relayer");
  address internal prover = makeAddr("prover");
  TestToken internal token;
  RelayExecutor internal executor;
  ProofTimestamper internal timestamper;
  RelayVault internal vault;
  RelayCall internal relayCall;
  OutboxWitness internal witness;

  function setUp() public {
    address outbox = makeAddr("outbox");
    vm.etch(rollup, hex"00");
    vm.etch(outbox, hex"00");
    token = new TestToken();
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getFeeAsset.selector), abi.encode(token));
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getInbox.selector), abi.encode(makeAddr("inbox")));
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getOutbox.selector), abi.encode(outbox));
    vm.mockCall(rollup, abi.encodeWithSelector(IHaveVersion.getVersion.selector), abi.encode(uint256(1)));
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getEthPerFeeAsset.selector), abi.encode(uint256(1e12)));
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getFirstProvenBy.selector, CHECKPOINT), abi.encode(prover));
    vm.mockCall(outbox, abi.encodeWithSelector(IOutbox.consume.selector), "");
    executor = new RelayExecutor(IRollup(rollup));
    timestamper = new ProofTimestamper(IRollup(rollup));
    vault = new RelayVault(executor, timestamper, bytes32(0));
    token.mint(address(vault), 1e30);

    relayCall.args = abi.encode(uint256(7));
    RelayRequest storage request = relayCall.request;
    request.app = APP;
    request.target = address(new NoopTarget());
    request.argsHash = Hash.sha256ToField(relayCall.args);
    request.argsLen = uint32(relayCall.args.length);
    request.gasLimit = 100_000;
    request.maxAztecPerGas = 1e12;
    request.relayTip = 1e18;
    request.deadline = uint64(block.timestamp + 600);
    request.latencyTip = LATENCY_TIP;
    request.latencyDeadline = uint64(block.timestamp + 300);
    witness.epoch = Epoch.wrap(EPOCH);
    witness.leafIndex = ((CHECKPOINT - FIRST_CHECKPOINT) << 1) | 1;
    for (uint256 i = 0; i < 6; i++) {
      witness.path.push(bytes32(i));
    }
  }

  function test_paysTheLatencyTipToTheFirstProver() public {
    _prove();
    _execute();
    vm.expectEmit(address(vault));
    emit IRelayVault.LatencyTipPaid(Hash.sha256ToField(abi.encode(relayCall.request)), prover, LATENCY_TIP);
    uint256 payment = _claim();
    assertEq(payment, relayCall.request.relayTip);
    assertEq(token.balanceOf(relayer), payment);
    assertEq(token.balanceOf(prover), LATENCY_TIP);
    assertEq(vault.remainders(APP), _maxGasPayment());
  }

  function test_addsTheLatencyTipToThePaymentOfTheFirstProver() public {
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getFirstProvenBy.selector, CHECKPOINT), abi.encode(relayer));
    _prove();
    _execute();
    vm.expectEmit(address(vault));
    emit IRelayVault.Claimed(
      Hash.sha256ToField(abi.encode(relayCall.request)), relayer, relayCall.request.relayTip + LATENCY_TIP
    );
    uint256 payment = _claim();
    assertEq(payment, relayCall.request.relayTip + LATENCY_TIP);
    assertEq(token.balanceOf(relayer), payment);
  }

  function test_returnsALateLatencyTipToTheApp() public {
    vm.warp(relayCall.request.latencyDeadline + 1);
    _prove();
    _execute();
    _claim();
    assertEq(token.balanceOf(prover), 0);
    assertEq(vault.remainders(APP), _maxGasPayment() + LATENCY_TIP);
  }

  function test_returnsTheLatencyTipToTheAppWithoutARecordedProof() public {
    _execute();
    _claim();
    assertEq(token.balanceOf(prover), 0);
    assertEq(vault.remainders(APP), _maxGasPayment() + LATENCY_TIP);
  }

  function test_returnsTheLatencyTipOfAZeroProverToTheApp() public {
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getFirstProvenBy.selector, CHECKPOINT), abi.encode(address(0)));
    _prove();
    _execute();
    _claim();
    assertEq(vault.remainders(APP), _maxGasPayment() + LATENCY_TIP);
  }

  function test_onlyTheFirstRelayerToRunARequestIsPaid() public {
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei);
    vm.prank(relayer);
    executor.execute(relayCall);
    (, uint96 gasPayment) = executor.receipts(Hash.sha256ToField(abi.encode(relayCall.request)));
    ProvenRequest[] memory claims = new ProvenRequest[](1);
    claims[0] = ProvenRequest(relayCall.request, witness);

    vm.startPrank(makeAddr("other relayer"));
    vm.expectRevert(IRelayExecutor.AlreadyExecuted.selector);
    executor.execute(relayCall);
    vm.expectRevert(abi.encodeWithSelector(IRelayVault.ReceiptNotFound.selector, 0));
    vault.claim(claims);
    vm.stopPrank();

    vm.prank(relayer);
    vault.claim(claims);
    assertGt(gasPayment, 0);
    assertEq(token.balanceOf(relayer), gasPayment + relayCall.request.relayTip);
  }

  function test_aClaimedRequestCannotRunAgain() public {
    _execute();
    _claim();
    vm.prank(makeAddr("other relayer"));
    vm.expectRevert(IRelayExecutor.AlreadyExecuted.selector);
    executor.execute(relayCall);
  }

  function test_aRefundPaysAnEarnedLatencyTipToTheFirstProver() public {
    _prove();
    vm.warp(relayCall.request.deadline + 1);
    assertEq(_refund(), relayCall.request.relayTip);
    assertEq(token.balanceOf(relayer), relayCall.request.relayTip);
    assertEq(token.balanceOf(prover), LATENCY_TIP);
    assertEq(vault.remainders(APP), 179_844e12);
  }

  function test_aRefundByTheFirstProverPaysItBothTips() public {
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getFirstProvenBy.selector, CHECKPOINT), abi.encode(relayer));
    _prove();
    vm.warp(relayCall.request.deadline + 1);
    assertEq(_refund(), relayCall.request.relayTip + LATENCY_TIP);
    assertEq(token.balanceOf(relayer), relayCall.request.relayTip + LATENCY_TIP);
    assertEq(vault.remainders(APP), _maxGasPayment());
  }

  function test_aBatchOfRefundsPaysEveryRelayTip() public {
    ProvenRequest[] memory refunds = new ProvenRequest[](2);
    refunds[0] = ProvenRequest(relayCall.request, witness);
    relayCall.request.app = OTHER_APP;
    relayCall.request.relayTip = 3e18;
    relayCall.request.latencyTip = 0;
    refunds[1] = ProvenRequest(relayCall.request, witness);

    vm.warp(relayCall.request.deadline + 1);
    vm.expectEmit(address(vault));
    emit IRelayVault.Refunded(
      Hash.sha256ToField(abi.encode(refunds[0].request)), relayer, 1e18, _maxGasPayment() + LATENCY_TIP
    );
    vm.expectEmit(address(vault));
    emit IRelayVault.Refunded(Hash.sha256ToField(abi.encode(refunds[1].request)), relayer, 3e18, _maxGasPayment());
    vm.prank(relayer);
    assertEq(vault.refund(refunds), 4e18);
    assertEq(token.balanceOf(relayer), 4e18);
    assertEq(vault.remainders(APP), _maxGasPayment() + LATENCY_TIP);
    assertEq(vault.remainders(OTHER_APP), _maxGasPayment());
  }

  function test_aBatchWithARequestThatIsNotDueIsNotRefunded() public {
    ProvenRequest[] memory refunds = new ProvenRequest[](2);
    refunds[0] = ProvenRequest(relayCall.request, witness);
    vm.warp(relayCall.request.deadline + 1);
    relayCall.request.deadline = uint64(block.timestamp);
    refunds[1] = ProvenRequest(relayCall.request, witness);
    vm.expectRevert(abi.encodeWithSelector(IRelayVault.RefundTooEarly.selector, 1));
    vault.refund(refunds);
  }

  function test_namesTheFirstProverOnlyForAnEarnedLatencyTip() public {
    assertEq(vault.latencyTipProver(relayCall.request, witness), address(0));
    _prove();
    assertEq(vault.latencyTipProver(relayCall.request, witness), prover);
    relayCall.request.latencyTip = 0;
    assertEq(vault.latencyTipProver(relayCall.request, witness), address(0));
  }

  function test_namesTheFirstProverOfACheckpointThatOnlyTheSecondProofCovers() public {
    _prove(EPOCH, FIRST_CHECKPOINT, FIRST_CHECKPOINT - 1, CHECKPOINT - 1);
    assertEq(vault.latencyTipProver(relayCall.request, witness), address(0));
    _prove(EPOCH, FIRST_CHECKPOINT, CHECKPOINT - 1, CHECKPOINT + 1);
    assertEq(vault.latencyTipProver(relayCall.request, witness), prover);
  }

  function test_theFirstProofThatCoversTheCheckpointDecidesTheLatencyTip() public {
    _prove(EPOCH, FIRST_CHECKPOINT, FIRST_CHECKPOINT - 1, CHECKPOINT - 1);
    uint256 snapshot = vm.snapshotState();
    _prove(EPOCH, FIRST_CHECKPOINT, CHECKPOINT - 1, CHECKPOINT);
    vm.warp(relayCall.request.latencyDeadline + 1);
    _prove(EPOCH, FIRST_CHECKPOINT, CHECKPOINT, CHECKPOINT + 1);
    assertEq(vault.latencyTipProver(relayCall.request, witness), prover);

    vm.revertToState(snapshot);
    vm.warp(relayCall.request.latencyDeadline + 1);
    _prove(EPOCH, FIRST_CHECKPOINT, CHECKPOINT - 1, CHECKPOINT);
    assertEq(vault.latencyTipProver(relayCall.request, witness), address(0));
  }

  function test_aProofOfTheNextEpochEarnsNoLatencyTip() public {
    _prove(EPOCH, FIRST_CHECKPOINT, FIRST_CHECKPOINT - 1, CHECKPOINT - 1);
    _prove(EPOCH + 1, CHECKPOINT + 1, CHECKPOINT, CHECKPOINT + 2);
    assertEq(vault.latencyTipProver(relayCall.request, witness), address(0));
  }

  function test_aRequestThatNeverRanIsRefundedRightAfterItsLastDeadline() public {
    relayCall.request.latencyDeadline = relayCall.request.deadline + 100;
    vm.warp(relayCall.request.latencyDeadline);
    vm.expectRevert(abi.encodeWithSelector(IRelayVault.RefundTooEarly.selector, 0));
    _refund();

    vm.warp(relayCall.request.latencyDeadline + 1);
    _refund();
    assertEq(token.balanceOf(relayer), relayCall.request.relayTip);
    assertEq(vault.remainders(APP), _maxGasPayment() + LATENCY_TIP);
  }

  function test_aRequestThatRanIsRefundedOnlyAfterTheClaimWindow() public {
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei);
    _execute();
    vm.warp(relayCall.request.deadline + vault.CLAIM_WINDOW());
    vm.expectRevert(abi.encodeWithSelector(IRelayVault.RefundTooEarly.selector, 0));
    _refund();

    vm.warp(relayCall.request.deadline + vault.CLAIM_WINDOW() + 1);
    _refund();
    assertEq(token.balanceOf(relayer), relayCall.request.relayTip);
    assertEq(vault.remainders(APP), _maxGasPayment() + LATENCY_TIP);
  }

  function _prove() internal {
    _prove(EPOCH, FIRST_CHECKPOINT, FIRST_CHECKPOINT - 1, CHECKPOINT);
  }

  function _prove(uint256 _epoch, uint256 _start, uint256 _proven, uint256 _end) internal {
    vm.mockCall(
      rollup, abi.encodeWithSelector(IRollup.getTips.selector), abi.encode(ChainTips({pending: _end, proven: _proven}))
    );
    vm.mockCall(rollup, abi.encodeWithSelector(IRollupCore.submitEpochRootProof.selector), "");
    vm.mockCall(rollup, abi.encodeWithSelector(IRollup.getEpochForCheckpoint.selector, _start), abi.encode(_epoch));
    SubmitEpochRootProofArgs memory args;
    args.start = _start;
    args.end = _end;
    timestamper.submitEpochRootProof(args);
  }

  function _execute() internal {
    vm.prank(relayer);
    executor.execute(relayCall);
  }

  function _claim() internal returns (uint256) {
    ProvenRequest[] memory claims = new ProvenRequest[](1);
    claims[0] = ProvenRequest(relayCall.request, witness);
    vm.prank(relayer);
    return vault.claim(claims);
  }

  function _refund() internal returns (uint256) {
    ProvenRequest[] memory refunds = new ProvenRequest[](1);
    refunds[0] = ProvenRequest(relayCall.request, witness);
    vm.prank(relayer);
    return vault.refund(refunds);
  }

  function maxGasPayment(RelayRequest calldata _request) external pure returns (uint256) {
    return RelayLib.maxGasPayment(_request);
  }

  function _maxGasPayment() internal view returns (uint256) {
    return this.maxGasPayment(relayCall.request);
  }
}
