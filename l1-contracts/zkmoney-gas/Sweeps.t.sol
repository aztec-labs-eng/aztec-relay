// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {DepositSubsidyGasRowsFixture} from "@test/subsidy-check/fork/DepositSubsidyGasRowsFixture.sol";
import {RelayHarness} from "./RelayHarness.sol";

/// forge-config: default.isolate = true
contract ZkMoneySweepsGasTest is DepositSubsidyGasRowsFixture, RelayHarness {
  function setUp() public override {
    super.setUp();
    _deployRelay(address(rollup));
  }

  function _stageRows() internal override {
    deal(address(SUSDS), TABLE_BENEFICIARY, 1);
    OperationExecutor executor = operationExecutor;
    operationExecutor = OperationExecutor(TABLE_BENEFICIARY);
    _stageRow("daiDepositFirstSweep");
    _stageRow("daiDepositResweep");
    _stageRow("daiDepositFirstSweepUsdc");
    _stageRow("daiDepositFirstSweepUsdt");
    _stageRow("susdsDepositFirstSweep");
    _stageRow("daiRegistrationFirstSweep");
    _stageRow("daiRegistrationFirstSweepUsdc");
    _stageRow("daiRegistrationFirstSweepUsdt");
    operationExecutor = executor;
  }

  function test_01_daiDeposit() external {
    _sweep("DAI deposit, first sweep of an address", "daiDepositFirstSweep", 550_000);
  }

  function test_02_daiDepositAgain() external {
    _sweep("DAI deposit, later sweep of the same address", "daiDepositResweep", 550_000);
  }

  function test_03_usdcDeposit() external {
    _sweep("USDC deposit, swapped to DAI", "daiDepositFirstSweepUsdc", 550_000);
  }

  function test_04_usdtDeposit() external {
    _sweep("USDT deposit, swapped to DAI", "daiDepositFirstSweepUsdt", 550_000);
  }

  function test_05_susdsDeposit() external {
    _sweep("sUSDS deposit", "susdsDepositFirstSweep", 550_000);
  }

  function test_06_daiRegistration() external {
    _sweep("Registration paid in DAI", "daiRegistrationFirstSweep", 1_700_000);
  }

  function test_07_usdcRegistration() external {
    _sweep("Registration paid in USDC", "daiRegistrationFirstSweepUsdc", 1_700_000);
  }

  function test_08_usdtRegistration() external {
    _sweep("Registration paid in USDT", "daiRegistrationFirstSweepUsdt", 1_700_000);
  }

  function test_99_claimOfTen() external {
    _claimOfTen();
  }

  function _sweep(string memory _name, string memory _row, uint64 _gasLimit) internal {
    Relay memory relay = relays[_row];
    _openNextInboxBucket();
    _relay(_name, address(relay.subsidy), relay.inner, _gasLimit);
    assertEq(IERC20(relay.input).balanceOf(relay.sipa), 0, "the sweep lands");
  }
}
