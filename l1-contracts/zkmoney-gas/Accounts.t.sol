// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {FeeJuicePortal} from "@aztec/core/messagebridge/FeeJuicePortal.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20 as IERC20OZ} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {AddPasskeyIntent} from "@periphery/AddPasskeySIPA.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {FeePool} from "@periphery/fee_pool/FeePool.sol";
import {FPCFunderFeePool} from "@periphery/fpc_funder/FPCFunderFeePool.sol";
import {IFeePool} from "@periphery/interfaces/IFeePool.sol";
import {INamePortal} from "@periphery/interfaces/INamePortal.sol";
import {IOperationExecutor} from "@periphery/interfaces/IOperationExecutor.sol";
import {DAI} from "@periphery/MainnetAddresses.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {DaiRelayForkFixture} from "@test/fork/DaiRelayForkFixture.sol";
import {SweepGasCeilings} from "@test/helpers/SweepGasCeilings.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {AddPasskeySIPAFixture} from "@test/periphery/AddPasskeySIPA.t.sol";
import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";
import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {RelayHarness} from "./RelayHarness.sol";

/// forge-config: default.isolate = true
contract ZkMoneyAccountsGasTest is DaiRelayForkFixture, AddPasskeySIPAFixture, RelayHarness {
  DepositSubsidy internal subsidy;
  FPCFunderFeePool internal funder;
  bytes internal passkeySweep;
  address internal passkeySipa;

  function setUp() public override(DaiRelayForkFixture, AddPasskeySIPAFixture) {
    super.setUp();
    _deployRelay(address(rollup));
    subsidy = new DepositSubsidy(
      OWNER,
      address(portal),
      IOperationExecutor(address(operationExecutor)),
      CHAINLINK_ETH_USD,
      SweepGasCeilings.initial(sipaFactories)
    );
    deal(address(DAI), TABLE_BENEFICIARY, 1);
    deal(address(DAI), address(portal), 1_000_000 ether);
    _notifyOnce();
    _stagePasskey();
    _stageFunder();
  }

  function test_10_addPasskey() external {
    _openNextInboxBucket();
    _relay("Add a passkey, paid in DAI", address(subsidy), passkeySweep, 800_000);
    assertEq(account.authKeyCount(), 2, "the passkey is added");
  }

  function test_11_recordUpdate() external {
    bytes memory handleOps = _recordUpdate(_newRecord(), NAME_PORTAL_RECIPIENT);
    _openNextInboxBucket();
    _relay("Account record update", address(entryPoint), handleOps, 1_150_000);
    assertEq(destination.getUserRecord(address(account)).l2Address, NEW_L2_ADDRESS, "the record is updated");
  }

  function test_12_fundFpc() external {
    _openNextInboxBucket();
    _relay("Fee top-up (FPC funding)", address(funder), abi.encodeCall(FPCFunderFeePool.depositAsFeeJuice, ()), 400_000);
    assertEq(funder.fundableBalance(), 0, "the pool is drained");
  }

  function _notifyOnce() internal {
    vm.prank(address(account));
    namePortal.notify(address(account), NAME_PORTAL_RECIPIENT, ROLLUP_VERSION);
  }

  function _stagePasskey() internal {
    AddPasskeyIntent memory intent = _addIntent();
    bytes memory data = abi.encode(intent);
    passkeySipa = addPasskeySIPAFactory.predictSIPA(keccak256(data), regRecovery, false);
    deal(address(DAI), passkeySipa, 10 ether);
    passkeySweep = abi.encodeCall(
      DepositSubsidy.deployAndSweepForSubsidy,
      (addPasskeySIPAFactory, regRecovery, false, address(DAI), TABLE_BENEFICIARY, data, _signOp(_userOp(intent)))
    );
  }

  function _recordUpdate(AccountMetadataRegistry.UserRecord memory _record, bytes32 _recipient)
    internal
    view
    returns (bytes memory)
  {
    AddPasskeyIntent memory intent = _addIntent();
    PackedUserOperation memory op = _userOp(intent);
    Execution[] memory batch = new Execution[](2);
    batch[0] = Execution(
      address(destination), 0, abi.encodeCall(AccountMetadataRegistry.setUserRecord, (address(account), _record))
    );
    batch[1] = Execution(
      address(namePortal), 0, abi.encodeCall(INamePortal.notify, (address(account), _recipient, ROLLUP_VERSION))
    );
    op.callData = abi.encodeCall(ERC7821.execute, (bytes32(uint256(1) << 248), abi.encode(batch)));
    op.signature = abi.decode(_signOp(op), (bytes));
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = op;
    return abi.encodeCall(entryPoint.handleOps, (ops, payable(address(account))));
  }

  function _stageFunder() internal {
    address aztec = address(relayRollup.getFeeAsset());
    registry.setCanonicalRollup(registry.getRollup(ROLLUP_VERSION));
    relayRollup.setFeeAssetPortal(
      new FeeJuicePortal(IRollup(address(rollup)), IERC20(aztec), wiredInbox, ROLLUP_VERSION)
    );
    MintableToken(aztec).mint(address(relayRollup.getFeeAssetPortal()), 1);
    FeePool pool = new FeePool(address(this), IERC20OZ(aztec));
    funder = new FPCFunderFeePool(IRegistry(address(registry)), ROLLUP_VERSION, bytes32(uint256(0xF9C)), pool, 500e18);
    pool.append(
      IFeePool.SpenderConfig({
        spender: address(funder),
        idleTimeout: 90 days,
        reserve: 0,
        activeUntil: type(uint64).max,
        amountPerPeriod: type(uint192).max,
        period: 1 days
      }),
      0
    );
    MintableToken(aztec).mint(address(pool), 10_000e18);
  }

  function _setupInbox() internal override(DaiRelayForkFixture, SweepGasFixture) {
    DaiRelayForkFixture._setupInbox();
  }

  function _setupOutbox() internal override(DaiRelayForkFixture, OxidePortalBase) {
    DaiRelayForkFixture._setupOutbox();
  }

  function _deployAccountFactory()
    internal
    override(DaiRelayForkFixture, RegistrationTestBase)
    returns (IOxideAccountFactory)
  {
    return DaiRelayForkFixture._deployAccountFactory();
  }
}
