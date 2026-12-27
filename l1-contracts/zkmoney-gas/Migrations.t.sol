// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {MigrationRelay} from "@test/periphery/migration/MigrationRelay.sol";
import {RelayHarness} from "./RelayHarness.sol";

/// forge-config: default.isolate = true
contract ZkMoneyMigrationsGasTest is MigrationRelay, RelayHarness {
  function setUp() public override {
    super.setUp();
    teeSigner = TEST_TEE_SIGNER;
    teePk = TEST_TEE_PK;
    _registerSigner();
    _deployRelay(address(rollup));
    _freezeForRefunds();
  }

  function test_30_frozenNotes() external {
    bytes memory refund = _frozenNotesMigrationCall(1, MIGRATION_COMMITMENT, MIGRATION_AMOUNT, 0, address(0), 1);
    uint256 verification = _frozenNotesVerificationGas();
    _openNextInboxBucket();
    uint256 before = _destinationBalance();
    _relay("Migration of one note to a new version", address(portal), refund, 3_400_000, verification);
    assertEq(_destinationBalance() - before, MIGRATION_AMOUNT, "the funds arrive in the new portal");
  }
}
