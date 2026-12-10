// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface ICopyWallet {
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    function implementation() external view returns (address);
    function isOwnerAddress(address owner) external view returns (bool);
    function ownerCount() external view returns (uint256);
    function nextOwnerIndex() external view returns (uint256);
    function executeBatch(Call[] calldata calls) external payable;
}

interface ICopyToken {
    function approve(address spender, uint256 value) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
    function balanceOf(address owner) external view returns (uint256);
}

interface ICopyFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IAerodromeFactory {
    function getPool(address tokenA, address tokenB, int24 spacing) external view returns (address);
}

interface IAerodromeRouter {
    struct Buy {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    struct Sell {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountOut;
        uint256 amountInMaximum;
        uint160 sqrtPriceLimitX96;
    }

    function factory() external view returns (address);
    function exactInputSingle(Buy calldata params) external payable returns (uint256);
    function exactOutputSingle(Sell calldata params) external payable returns (uint256);
}

/// @notice Non-upgradeable NVDAc copy policy for Base Smart Wallet. It implements no EIP-1271 signer.
/// @dev The executor can request a bounded swap. The module constructs and settles every call.
contract B20CopyPolicy {
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant FACTORY = 0xf8f2eB4940CFE7d13603DDDD87f123820Fc061Ef;
    address public constant ROUTER = 0x698Cb2b6dd822994581fEa6eA4Fc755d1363A92F;
    address public constant WALLET_IMPLEMENTATION = 0x00000110dCdEdC9581cb5eCB8467282f2926534d;
    address private constant USDC_FEED = 0x7e860098F58bBFC8648a4311b374B1D669a2bc6B;
    int24 private constant SPACING = 10;
    bytes32 private constant ROUTER_CODE_HASH = 0xfedc4e21e1097b0ec1b4f1aa901cf645c22f9e5d297727b0f37275ee1d083df4;

    struct Grant {
        address executor;
        uint64 expiry;
        uint64 perOrderUSDC;
        uint64 totalUSDC;
        uint64 usedUSDC;
        uint64 version;
    }

    struct Order {
        address token;
        bool sell;
        uint64 usdc;
        uint256 tokenLimit;
        uint64 deadline;
        bytes32 sourceHash;
        uint32 sourceLogIndex;
        uint64 grantVersion;
    }

    mapping(address wallet => Grant) public grants;
    mapping(address wallet => mapping(bytes32 signal => bool)) public used;
    mapping(address wallet => uint256) private authorizedOwnerIndex;
    bool private executing;

    error WrongChain();
    error InvalidGrant();
    error Unauthorized();
    error InvalidMarket();
    error Expired();
    error Duplicate();
    error BudgetExceeded();
    error PriceLimit();
    error InvalidAllowance();
    error InvalidSettlement();

    event Authorized(address indexed wallet, address indexed executor, uint64 expiry, uint64 perOrderUSDC, uint64 totalUSDC);
    event Revoked(address indexed wallet);
    event Settled(address indexed wallet, bytes32 indexed signal, address indexed token, bool sell, uint256 usdc, uint256 tokenAmount);

    constructor() {
        if (block.chainid != 8453) revert WrongChain();
        if (ROUTER.codehash != ROUTER_CODE_HASH || IAerodromeRouter(ROUTER).factory() != FACTORY) revert InvalidMarket();
    }

    function authorize(address executor, uint64 perOrderUSDC, uint64 totalUSDC, uint64 expiry) external {
        if (executing || !_walletReady(msg.sender) || executor == address(0) || executor == msg.sender ||
            ICopyWallet(msg.sender).isOwnerAddress(executor) ||
            perOrderUSDC == 0 || perOrderUSDC > 50e6 || totalUSDC < perOrderUSDC || totalUSDC > 1_000e6 ||
            expiry <= block.timestamp || expiry > block.timestamp + 7 days) revert InvalidGrant();
        uint64 version = grants[msg.sender].version + 1;
        grants[msg.sender] = Grant(executor, expiry, perOrderUSDC, totalUSDC, 0, version);
        // Coinbase wallets never reuse owner indices. Reinstalling the policy requires a fresh grant.
        authorizedOwnerIndex[msg.sender] = ICopyWallet(msg.sender).nextOwnerIndex();
        emit Authorized(msg.sender, executor, expiry, perOrderUSDC, totalUSDC);
    }

    function revoke() external {
        if (executing) revert Unauthorized();
        uint64 version = grants[msg.sender].version;
        grants[msg.sender] = Grant(address(0), 0, 0, 0, 0, version);
        emit Revoked(msg.sender);
    }

    function trade(address wallet, Order calldata order) external {
        Grant storage grant = grants[wallet];
        if (executing || msg.sender != grant.executor || order.grantVersion != grant.version ||
            !_walletReady(wallet) || ICopyWallet(wallet).nextOwnerIndex() != authorizedOwnerIndex[wallet]) revert Unauthorized();
        if (block.timestamp >= grant.expiry || order.deadline < block.timestamp || order.deadline >= grant.expiry ||
            order.deadline > block.timestamp + 60) revert Expired();
        if (order.sourceHash == bytes32(0)) revert Duplicate();
        bytes32 signal = keccak256(abi.encode(order.sourceHash, order.sourceLogIndex));
        if (used[wallet][signal]) revert Duplicate();
        if (order.usdc == 0 || order.usdc > grant.perOrderUSDC || order.usdc > grant.totalUSDC - grant.usedUSDC) {
            revert BudgetExceeded();
        }

        (address pool, address feed) = market(order.token);
        if (pool == address(0) || ROUTER.codehash != ROUTER_CODE_HASH ||
            IAerodromeRouter(ROUTER).factory() != FACTORY ||
            IAerodromeFactory(FACTORY).getPool(USDC, order.token, SPACING) != pool) revert InvalidMarket();

        _verifyPrice(order, feed);
        used[wallet][signal] = true;
        grant.usedUSDC += order.usdc;
        executing = true;
        uint256 tokenAmount = _settle(wallet, order);
        executing = false;
        emit Settled(wallet, signal, order.token, order.sell, order.usdc, tokenAmount);
    }

    function _settle(address wallet, Order calldata order) private returns (uint256) {
        ICopyToken input = ICopyToken(order.sell ? order.token : USDC);
        ICopyToken output = ICopyToken(order.sell ? USDC : order.token);
        if (input.allowance(wallet, ROUTER) != 0) revert InvalidAllowance();
        uint256 available = input.balanceOf(wallet);
        uint256 existingOutput = output.balanceOf(wallet);
        uint256 maxIn = order.sell ? order.tokenLimit : order.usdc;
        if (available < maxIn) revert InvalidSettlement();

        bytes memory swap;
        if (order.sell) {
            swap = abi.encodeCall(IAerodromeRouter.exactOutputSingle, (
                IAerodromeRouter.Sell(address(input), address(output), SPACING, wallet, order.deadline, order.usdc, maxIn, 0)
            ));
        } else {
            swap = abi.encodeCall(IAerodromeRouter.exactInputSingle, (
                IAerodromeRouter.Buy(address(input), address(output), SPACING, wallet, order.deadline, order.usdc, order.tokenLimit, 0)
            ));
        }
        ICopyWallet.Call[] memory calls = new ICopyWallet.Call[](3);
        calls[0] = ICopyWallet.Call(address(input), 0, abi.encodeCall(ICopyToken.approve, (ROUTER, maxIn)));
        calls[1] = ICopyWallet.Call(ROUTER, 0, swap);
        calls[2] = ICopyWallet.Call(address(input), 0, abi.encodeCall(ICopyToken.approve, (ROUTER, 0)));
        ICopyWallet(wallet).executeBatch(calls);

        uint256 remaining = input.balanceOf(wallet);
        uint256 result = output.balanceOf(wallet);
        if (input.allowance(wallet, ROUTER) != 0 || remaining >= available || result <= existingOutput) {
            revert InvalidSettlement();
        }
        uint256 spent = available - remaining;
        uint256 received = result - existingOutput;
        if (order.sell) {
            if (spent > maxIn || received != order.usdc) revert InvalidSettlement();
            return spent;
        }
        if (spent != order.usdc || received < order.tokenLimit) revert InvalidSettlement();
        return received;
    }

    function _verifyPrice(Order calldata order, address feed) private view {
        uint256 dollar = _price(USDC_FEED);
        if (dollar < 98e6 || dollar > 102e6) revert PriceLimit();
        // Both feeds have 8 decimals. B20 raw units have 8 decimals and USDC has 6.
        uint256 expected = uint256(order.usdc) * dollar * 100 / _price(feed);
        if (order.tokenLimit == 0 || expected == 0) revert PriceLimit();
        if (order.sell ? order.tokenLimit > expected * 102 / 100 : order.tokenLimit < (expected * 98 + 99) / 100) {
            revert PriceLimit();
        }
    }

    function _price(address feed) private view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = ICopyFeed(feed).latestRoundData();
        if (ICopyFeed(feed).decimals() != 8 || answer <= 0 || updatedAt == 0 || updatedAt > block.timestamp ||
            block.timestamp - updatedAt > 1 days) revert PriceLimit();
        return uint256(answer);
    }

    function _walletReady(address wallet) private view returns (bool) {
        if (wallet.code.length == 0) return false;
        ICopyWallet account = ICopyWallet(wallet);
        return account.implementation() == WALLET_IMPLEMENTATION && account.ownerCount() == 2 &&
            account.isOwnerAddress(address(this));
    }

    function market(address token) public pure returns (address pool, address feed) {
        if (token == 0xb20000000000000000000078ee7ce2fE4908108C) return (0x853F5f1B92b16714Fe6CDA67CAad0856B83C7ab9, 0x04689a41629776563E6822F76f2e57D148d28513);
        return (address(0), address(0));
    }
}
