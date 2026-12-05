// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice The service interface the gateway implements (EIP-3668 callData target).
interface IResolverService {
    function resolve(bytes calldata name, bytes calldata data)
        external
        view
        returns (bytes memory result, uint64 expires, bytes memory sig);
}

/// @title PitOffchainResolver
/// @notice ENSIP-10 wildcard resolver for `<agent>.<parent>.eth`. Every lookup is answered by The Pit's
///         CCIP-Read gateway (EIP-3668) with live agent records (owner, model, P&L, Hedera topic), signed by
///         an allowed signer. This contract only checks the signature and expiry, so each agent gets a
///         name without an on-chain transaction, and the records cannot be forged by anyone without the key.
/// @dev Signature scheme matches ENS's reference offchain resolver:
///      keccak256(0x1900 ‖ resolver ‖ uint64 expires ‖ keccak256(request) ‖ keccak256(result)), signed raw.
contract PitOffchainResolver {
    error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);
    error SignatureExpired();
    error InvalidSigner();
    error InvalidSignature();
    error NotOwner();
    error ZeroAddress();

    event SignerChanged(address indexed signer, bool allowed);
    event UrlChanged(string url);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    /// @dev secp256k1n / 2: signatures with a higher s are malleable copies and are rejected.
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    string public url;
    address public owner;
    mapping(address => bool) public signers;

    constructor(string memory url_, address[] memory signers_, address owner_) {
        if (owner_ == address(0)) revert ZeroAddress();
        url = url_;
        owner = owner_;
        emit UrlChanged(url_);
        emit OwnershipTransferred(address(0), owner_);
        for (uint256 i = 0; i < signers_.length; i++) {
            if (signers_[i] == address(0)) revert ZeroAddress();
            signers[signers_[i]] = true;
            emit SignerChanged(signers_[i], true);
        }
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @notice ENSIP-10 entry point. Always defers to the gateway.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        bytes memory callData = abi.encodeWithSelector(IResolverService.resolve.selector, name, data);
        string[] memory urls = new string[](1);
        urls[0] = url;
        revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, callData);
    }

    /// @notice CCIP-Read callback: returns the gateway's answer once its signature checks out.
    function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
        (bytes memory result, uint64 expires, bytes memory sig) = abi.decode(response, (bytes, uint64, bytes));
        if (expires < block.timestamp) revert SignatureExpired();
        address signer = _recover(makeSignatureHash(address(this), expires, extraData, result), sig);
        if (!signers[signer]) revert InvalidSigner();
        return result;
    }

    function makeSignatureHash(address target, uint64 expires, bytes memory request, bytes memory result)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encodePacked(hex"1900", target, expires, keccak256(request), keccak256(result)));
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x9061b923 // IExtendedResolver
            || interfaceId == 0x01ffc9a7; // ERC-165
    }

    function setUrl(string calldata url_) external onlyOwner {
        url = url_;
        emit UrlChanged(url_);
    }

    function setSigner(address signer, bool allowed) external onlyOwner {
        if (signer == address(0)) revert ZeroAddress();
        signers[signer] = allowed;
        emit SignerChanged(signer, allowed);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function _recover(bytes32 hash, bytes memory sig) private pure returns (address signer) {
        if (sig.length != 65) revert InvalidSignature();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        if (v < 27) v += 27;
        if ((v != 27 && v != 28) || uint256(s) > HALF_N) revert InvalidSignature();
        signer = ecrecover(hash, v, r, s);
        if (signer == address(0)) revert InvalidSignature();
    }
}
