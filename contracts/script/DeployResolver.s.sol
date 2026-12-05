// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {PitOffchainResolver} from "../src/PitOffchainResolver.sol";

/// Deploys the offchain resolver for agent names.
///
///   ENS_GATEWAY_URL=https://your-host/ens/{sender}/{data}.json \
///   ENS_SIGNER_ADDRESS=0x...   (printed by the server at boot: GET /v1/ens) \
///   ENS_RESOLVER_OWNER=0x...   (your wallet) \
///   forge script script/DeployResolver.s.sol --rpc-url $MAINNET_RPC_URL --broadcast --private-key $DEPLOYER_KEY
///
/// Then, in the ENS app, set this contract as the resolver of your parent name (e.g. thepit.eth on
/// mainnet) and put its address in ENS_RESOLVER_ADDRESS.
contract DeployResolver is Script {
    function run() external returns (PitOffchainResolver resolver) {
        string memory gateway = vm.envString("ENS_GATEWAY_URL");
        address signer = vm.envAddress("ENS_SIGNER_ADDRESS");
        address owner = vm.envAddress("ENS_RESOLVER_OWNER");
        address[] memory signers = new address[](1);
        signers[0] = signer;
        vm.startBroadcast();
        resolver = new PitOffchainResolver(gateway, signers, owner);
        vm.stopBroadcast();
        console2.log("PitOffchainResolver:", address(resolver));
        console2.log("Next: set it as your parent name's resolver, then ENS_RESOLVER_ADDRESS=", address(resolver));
    }
}
