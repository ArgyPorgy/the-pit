// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {PitOffchainResolver, IResolverService} from "../src/PitOffchainResolver.sol";

contract PitOffchainResolverTest is Test {
    PitOffchainResolver resolver;
    uint256 constant SIGNER_KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80; // anvil #0 (public test key)
    address signer;
    address owner = address(0xB0B);
    address constant TARGET = 0x1111111111111111111111111111111111111111;
    string constant URL = "https://pit.example/ens/{sender}/{data}.json";

    // Produced by the TypeScript gateway (apps/server/src/ens.ts signatureHash + viem sign) for TARGET.
    bytes constant TS_CALLDATA =
        hex"9061b92300000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000080000000000000000000000000000000000000000000000000000000000000001205616c7068610674686570697403657468000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008459d1d43c082953bc451ae71238f688c170993ab92c366d04882c74ca3b0fc4db248732270000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000000375726c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";
    bytes constant TS_RESULT =
        hex"0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002068747470733a2f2f6578616d706c652e6f72672f6167656e74732f616c706861";
    bytes constant TS_SIG =
        hex"b04b4f1fd25c54942ea0e51e469a804ed3222f34c8c73417c1042b1b03ea46a01a144bf80b6dbc62274c6b2c842481c719737c89be8363432ae354188fdd1edc1b";
    uint64 constant TS_EXPIRES = 4102444800;

    function setUp() public {
        signer = vm.addr(SIGNER_KEY);
        address[] memory signers = new address[](1);
        signers[0] = signer;
        deployCodeTo("PitOffchainResolver.sol:PitOffchainResolver", abi.encode(URL, signers, owner), TARGET);
        resolver = PitOffchainResolver(TARGET);
    }

    function _sign(uint256 key, uint64 expires, bytes memory request, bytes memory result) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, resolver.makeSignatureHash(address(resolver), expires, request, result));
        return abi.encodePacked(r, s, v);
    }

    function test_resolveRevertsWithOffchainLookup() public {
        bytes memory name = hex"05616c706861067468657069740365746800";
        bytes memory data = abi.encodeWithSignature("addr(bytes32)", bytes32(uint256(1)));
        bytes memory callData = abi.encodeWithSelector(IResolverService.resolve.selector, name, data);
        string[] memory urls = new string[](1);
        urls[0] = URL;
        vm.expectRevert(
            abi.encodeWithSelector(
                PitOffchainResolver.OffchainLookup.selector, address(resolver), urls, callData, resolver.resolveWithProof.selector, callData
            )
        );
        resolver.resolve(name, data);
    }

    function test_acceptsSignatureFromTypeScriptGateway() public {
        vm.warp(1_800_000_000);
        bytes memory out = resolver.resolveWithProof(abi.encode(TS_RESULT, TS_EXPIRES, TS_SIG), TS_CALLDATA);
        assertEq(keccak256(out), keccak256(TS_RESULT));
        assertEq(abi.decode(out, (string)), "https://example.org/agents/alpha");
    }

    function test_rejectsTamperedResult() public {
        bytes memory forged = abi.encode("https://evil.example");
        vm.expectRevert(PitOffchainResolver.InvalidSigner.selector);
        resolver.resolveWithProof(abi.encode(forged, TS_EXPIRES, TS_SIG), TS_CALLDATA);
    }

    function test_rejectsReplayForAnotherRequest() public {
        bytes memory otherRequest = abi.encodeWithSelector(IResolverService.resolve.selector, hex"00", hex"00");
        vm.expectRevert(PitOffchainResolver.InvalidSigner.selector);
        resolver.resolveWithProof(abi.encode(TS_RESULT, TS_EXPIRES, TS_SIG), otherRequest);
    }

    function test_rejectsExpired() public {
        bytes memory req = hex"1234";
        bytes memory res = abi.encode(uint256(42));
        uint64 expires = uint64(block.timestamp + 10);
        bytes memory sig = _sign(SIGNER_KEY, expires, req, res);
        vm.warp(block.timestamp + 11);
        vm.expectRevert(PitOffchainResolver.SignatureExpired.selector);
        resolver.resolveWithProof(abi.encode(res, expires, sig), req);
    }

    function test_rejectsUnknownSigner() public {
        bytes memory req = hex"1234";
        bytes memory res = abi.encode(uint256(42));
        uint64 expires = uint64(block.timestamp + 300);
        bytes memory sig = _sign(0xBEEF, expires, req, res);
        vm.expectRevert(PitOffchainResolver.InvalidSigner.selector);
        resolver.resolveWithProof(abi.encode(res, expires, sig), req);
    }

    function test_rejectsMalleableSignature() public {
        bytes memory req = hex"1234";
        bytes memory res = abi.encode(uint256(42));
        uint64 expires = uint64(block.timestamp + 300);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, resolver.makeSignatureHash(address(resolver), expires, req, res));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory flipped = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        vm.expectRevert(PitOffchainResolver.InvalidSignature.selector);
        resolver.resolveWithProof(abi.encode(res, expires, flipped), req);
    }

    function test_ownerManagesSignersAndUrl() public {
        address newSigner = address(0xCAFE);
        vm.expectRevert(PitOffchainResolver.NotOwner.selector);
        resolver.setSigner(newSigner, true);
        vm.startPrank(owner);
        resolver.setSigner(newSigner, true);
        resolver.setSigner(signer, false);
        resolver.setUrl("https://new.example/{sender}/{data}.json");
        vm.stopPrank();
        assertTrue(resolver.signers(newSigner));
        assertFalse(resolver.signers(signer));
        vm.warp(1_800_000_000);
        vm.expectRevert(PitOffchainResolver.InvalidSigner.selector);
        resolver.resolveWithProof(abi.encode(TS_RESULT, TS_EXPIRES, TS_SIG), TS_CALLDATA);
    }

    function test_supportsExtendedResolver() public view {
        assertTrue(resolver.supportsInterface(0x9061b923));
        assertTrue(resolver.supportsInterface(0x01ffc9a7));
        assertFalse(resolver.supportsInterface(0x3b3b57de));
    }
}
