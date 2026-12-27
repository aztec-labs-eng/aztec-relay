// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {MultiStepExecutor} from "@periphery/MultiStepExecutor.sol";
import {RelayWithdrawalAdapter} from "@periphery/RelayWithdrawalAdapter.sol";
import {
  StablecoinWithdrawalSubsidyGasRowsFixture
} from "@test/subsidy-check/fork/StablecoinWithdrawalSubsidyGasRowsFixture.sol";
import {RelayHarness} from "./RelayHarness.sol";

/// forge-config: default.isolate = true
contract ZkMoneyWithdrawalsGasTest is StablecoinWithdrawalSubsidyGasRowsFixture, RelayHarness {
  uint256 internal constant TRANSFERS = 2;

  RelayWithdrawalAdapter internal adapter;
  MultiStepExecutor internal multiStepExecutor;

  function setUp() public override {
    super.setUp();
    adapter = new RelayWithdrawalAdapter();
    multiStepExecutor = new MultiStepExecutor();
    _deployRelay(address(rollup));
  }

  function _stageRows() internal override {
    _stageRow("daiWithdrawalDai");
    _stageRow("daiWithdrawalUsdc");
    _stageRow("daiWithdrawalUsdt");
    _stageRow("daiWithdrawalUsdcGasShare");
    _stageRow("daiWithdrawalUsdtGasShare");
    _stageRow("susdsWithdrawalSusds");
  }

  function test_20_dai() external {
    _withdraw("Withdrawal in DAI", "daiWithdrawalDai", 250_000, 32, 0);
  }

  function test_21_daiWithTip() external {
    _withdraw("Withdrawal in DAI, with a latency tip", "daiWithdrawalDai", 250_000, 8, LATENCY_TIP);
  }

  function test_22_usdc() external {
    _withdraw("Withdrawal in USDC", "daiWithdrawalUsdc", 650_000, 32, 0);
  }

  function test_23_usdt() external {
    _withdraw("Withdrawal in USDT", "daiWithdrawalUsdt", 650_000, 32, 0);
  }

  function test_24_usdcGasShare() external {
    _withdraw("Withdrawal in USDC, plus some ETH for gas", "daiWithdrawalUsdcGasShare", 650_000, 32, 0);
  }

  function test_25_usdtGasShare() external {
    _withdraw("Withdrawal in USDT, plus some ETH for gas", "daiWithdrawalUsdtGasShare", 650_000, 32, 0);
  }

  function test_26_susds() external {
    _withdraw("Withdrawal in sUSDS", "susdsWithdrawalSusds", 250_000, 32, 0);
  }

  function test_27_multiStep() external {
    _select(rows["daiWithdrawalDai"], 0);
    WithdrawParams memory p = _params(rows["daiWithdrawalDai"].recipient);
    p.executor = address(multiStepExecutor);
    bytes memory payload = _multiStepPayload(p.recipient);
    _relayWithdrawal(
      "Multi-step withdrawal, 2 extra transfers",
      RelayWithdrawalAdapter.withdraw32.selector,
      32 * 32,
      p,
      payload,
      800_000,
      32,
      0
    );
  }

  function _withdraw(
    string memory _name,
    string memory _row,
    uint64 _gasLimit,
    uint256 _checkpoints,
    uint128 _latencyTip
  ) internal {
    Row memory row = rows[_row];
    _select(row, 0);
    WithdrawParams memory p = _params(row.recipient);
    _relayWithdrawal(
      _name,
      RelayWithdrawalAdapter.withdraw4.selector,
      4 * 32,
      p,
      _relayUserPayload(p),
      _gasLimit,
      _checkpoints,
      _latencyTip
    );
  }

  function _params(address _recipient) internal view returns (WithdrawParams memory p) {
    p = _defaultWithdrawParams();
    p.executor = _relayExecutor();
    p.recipient = _recipient;
    p.amount = RELAYED_WITHDRAWAL_AMOUNT;
    p.withdrawalId = RELAYED_WITHDRAWAL_ID;
    p.checkpointNumber = _firstCheckpoint() + 3;
    p.archiveRoot = ARCHIVE;
  }

  function _relayWithdrawal(
    string memory _name,
    bytes4 _selector,
    uint256 _payloadBytes,
    WithdrawParams memory p,
    bytes memory _payload,
    uint64 _gasLimit,
    uint256 _checkpoints,
    uint128 _latencyTip
  ) internal {
    p.userPayloadHash = Hash.sha256ToField(_payload);
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(teePk, _finalDigest(p));
    RelayWithdrawalAdapter.Withdrawal memory withdrawal = RelayWithdrawalAdapter.Withdrawal({
      portal: IOxidePortal(address(portal)),
      content: _content(p),
      userPayloadLength: _payload.length,
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignatureR: r,
      teeSignatureS: s,
      teeSignatureV: v
    });
    bytes memory args = bytes.concat(abi.encode(withdrawal), _payload, new bytes(_payloadBytes - _payload.length));
    _relayExit(_name, address(adapter), _selector, args, _messageHash(p), _gasLimit, _checkpoints, _latencyTip);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId), "the withdrawal lands");
  }

  function _multiStepPayload(address _recipient) internal pure returns (bytes memory) {
    MultiStepExecutor.Transfer[] memory transfers = new MultiStepExecutor.Transfer[](TRANSFERS);
    for (uint256 i = 0; i < TRANSFERS; i++) {
      transfers[i] = MultiStepExecutor.Transfer({amount: 1 ether, recipient: address(uint160(0xF00D + i))});
    }
    return abi.encode(
      MultiStepExecutor.UserPayload({
        relayerTip: 0,
        recoveryCommitment: bytes32(0),
        remainderRecipient: _recipient,
        transfers: transfers,
        steps: new MultiStepExecutor.Step[](0)
      })
    );
  }
}
