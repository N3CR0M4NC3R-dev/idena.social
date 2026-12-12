# idena.social

The smart contract behind [idena.social](https://idena.social): posts, replies, likes, tips and messages.

It stores only what it needs to check actions: who made each post, and each caller's identity for the current epoch. The content of a post or message is in the transaction that sends it. Events carry ids, which clients use to find that content and check it.

The live contract is: https://scan.idena.io/contract/0x4f6b6EcC66d23Ae91ff8074A56E840E9623e5CE6

## Methods

| Method | Arguments | What it does |
| --- | --- | --- |
| `makePost` | JSON: `{ message, channelId, replyToPostId, repostPostId, media, mediaType, tags, _gasLimit }`, all optional | Makes a post. `media` and `mediaType` are lists of the same length. `replyToPostId` and `repostPostId` must be existing posts. Refused if it has neither a message nor media. |
| `deletePost` | JSON: `{ postId }` | Deletes one of the caller's own posts. |
| `like` | `postId` (uint64), then optionally `_gasLimit` | Likes an existing post. |
| `unlike` | `postId` (uint64) | Withdraws a like. Nothing is checked. |
| `sendTip` | JSON: `{ postId, tipAmount, _gasLimit }`, with at least the tip sent as the call's amount | Sends `tipAmount` of what was sent to the post's poster. |
| `sendMessage` | JSON: `{ _gasLimit }`, then `content` (bytes) | Sends a private message. `content` is the encrypted message, in a format the UI defines. |
| `sendPublicMessage` | JSON: `{ _gasLimit }`, then `content` (bytes) | Sends a message anyone can read. |

Argument formats:

- A JSON argument is a `string` argument at index 0. Keys the contract doesn't declare are ignored, but stay in the transaction for clients to read.
- `makePost`'s `tags` is reserved for a planned feature and isn't used yet. If present, it must be a list of strings. Like the rest of a post's content, tags are read from the transaction's payload, not the event.
- `like` and `unlike` take the post id at index 0 as a `uint64` argument (8 bytes, little-endian), not as JSON, so nothing is parsed. `like` takes an optional `_gasLimit` at index 1 as a little-endian integer (a `uint64` argument works).
- The `content` of a message is at index 1, as raw bytes (a `hex` argument). The contract never parses it.
- Post ids in JSON are decimal text: digits only, at most 19, leading zeros allowed. The first post is `1`.
- `_gasLimit` is the wasm gas for the identity lookup's callback (see [Identity events](#identity-events)).

### Rules

- **Send 0 iDNA, except with tips.** Only `sendTip` reads the amount sent: idena-go gives a call that sends nothing a nil amount, and reading it fails the call on mainnet (the contract runner doesn't reproduce this). iDNA sent with any other call stays in the contract, which can't pay it out.
- **Tips are in base units.** `tipAmount` is a whole number of base units (1 iDNA = 10^18): 1 to 30 decimal digits, with no sign, spaces, decimal point or exponent. It can't be 0 or more than the amount sent. Whatever is sent beyond the tip stays in the contract for good.
- **Posts the UI would hide are refused**, so that nobody pays for them: no message and no media, `media` and `mediaType` of different lengths, or a reply or repost of a post that doesn't exist.
- **Deleting a post** removes it from the contract, so it can no longer be tipped, liked, replied to or reposted. It stays on the blockchain: other apps and indexers may keep copies. Tips already made stay where they went.
- **Likes are only events.** Nothing is stored, so the contract can't stop repeated likes, or an unlike of a post that wasn't liked. Clients count each address's last `like` or `unlike` of a post.
- **Private and public messages share one id sequence**, so a message id is unique across both.
- **Calls through another contract are refused**, by every method. A post's or message's content is read from the transaction's payload, which a call made by a contract doesn't have. And the node puts a called contract's events in the outer transaction's receipt, while indexers don't say which contract emitted each event: a contract could emit its own `deletePost` with someone else's post id, then call this contract, to make a transaction that looks like a delete. With this rule, every event from this contract comes from a transaction sent straight to it.

## Events

Addresses are 20 bytes. Ids are 16 bytes, little-endian (u128, as in earlier versions). Amounts are 16 bytes, big-endian. Text is UTF-8.

| Event | Args |
| --- | --- |
| `makePost` | caller, postId, channelId, replyToPostId, repostPostId. The referenced ids are decimal text without leading zeros, empty when there's none. |
| `deletePost` | caller, postId |
| `like` | caller, postId |
| `unlike` | caller, postId |
| `sendTip` | tipper, poster, postId, tipAmount, amount sent |
| `sendMessage` | sender, messageId |
| `sendPublicMessage` | sender, messageId |
| `_identity` / `identity` | address, stake (big-endian, empty for 0), state (u32), age (u32) |

Events don't carry content: `makePost` has no message, media or tags, and the message events have no message. See [Reading content](#reading-content).

### Identity events

`makePost`, `like`, `sendTip`, `sendMessage` and `sendPublicMessage` are followed by an identity event for the caller, so that clients can tell validated identities from new addresses. `deletePost` and `unlike` aren't.

- An address's first such action in an epoch looks its identity up, and the lookup's callback emits it as `identity`. The result is stored in `i:` and used for the rest of the epoch, emitted straight away as `_identity`. An identity that's killed mid-epoch keeps its earlier state until the next epoch.
- If the lookup fails, the callback emits a placeholder: state 0 (Undefined), stake empty, age 0. It isn't stored, so the next action looks the identity up again.
- If the callback runs out of gas, there's no identity event at all. The action itself still stands. Clients should treat a missing identity event as unverified, never as verified.
- The callback gets `_gasLimit` wasm gas, 1,000,000 by default. It uses about 250,000, plus about 30 per byte of the identity record, which comes to well under 400,000 even for an oversized record. Only gas actually used is charged, but the transaction's `maxFee` has to cover the reservation.

The callback (`_getIdentity`) can't be called directly: the VM refuses `_` methods outside a callback, and `@privateMethod` also checks that the caller is the contract itself.

## Reading content

The content is in the transaction's payload, a CallContract attachment (`CallContractAttachment.fromBytes` in idena-sdk-js):

- `makePost`: `args[0]` is the JSON, as UTF-8: `message`, `media`, `mediaType`, `tags` and the rest.
- `sendMessage` and `sendPublicMessage`: `args[1]` is the content's bytes.

A client should check, before using an event or a payload:

1. The transaction is a CallContract sent to this contract (its `to`), and its receipt succeeded. A failed call's payload is on-chain too, including posts the contract refused.
2. The receipt has the event for the method. Pick events by name, not by position.
3. The payload's method matches the event, and the transaction's sender is the event's caller.
4. The identity event's address is the caller.
5. A transaction fetched from an indexer hashes to the expected hash.

Take ids from the event, not from the payload. If a payload's JSON repeats a key, the contract and a client's JSON parser might each keep a different value; the event holds the one the contract checked.

## Reading state

| Key | Value |
| --- | --- |
| `p:` + post id (8 bytes, little-endian) | The post's poster, 20 bytes. Removed when the post is deleted. |
| `i:` + address (lowercase `0x` hex, as text) | The address's identity as last looked up: the epoch it was looked up in (u16), its state (u8) and age (u16), all little-endian, then its stake (the rest, big-endian). |
| `postId` | The last post id handed out, u64 little-endian. |
| `messageId` | The last message id handed out, u64 little-endian. |
| `STATE` | Always `{}`. The contract class keeps no fields, since every call would load and parse them. |

For example, `contract_readMap(contract, 'p:', '0x0100000000000000', 'hex')` reads post 1's poster, and `contract_readData(contract, 'postId', 'hex')` the last post id.

## Gas

Measured with the contract runner, for v6 and v7 doing the same thing: the contract's gas from the receipt, plus the call's payload at 10 gas per byte. Every transaction also pays about 1,010 gas for the rest of its 101 bytes, signature included.

| Action | v6 | v7 |
| --- | --- | --- |
| Post (43 characters) | 14,773 + 690 = 15,463 | 3,544 + 690 = 4,234 |
| Post with a 6 KB inline image | 108,547 + 81,090 = 189,637 | 10,249 + 81,090 = 91,339 |
| Reply | 14,826 + 890 = 15,716 | 3,811 + 890 = 4,701 |
| Like | 14,389 + 520 = 14,909 (a reply) | 2,641 + 160 = 2,801 |
| Unlike | — | 1,740 + 180 = 1,920 |
| Tip | 14,829 + 410 = 15,239 | 4,415 + 590 = 5,005 |
| Message (1 KB of encrypted content) | 41,141 + 21,320 = 62,461 | 2,862 + 10,200 = 13,062 |
| Delete a post | — | 2,016 + 280 = 2,296 |

- The first action of an epoch looks up the caller's identity, which adds about 4,300 (a post then costs 7,842 + 690). v6 at epoch 0 never looked identities up in the runner, so it has no comparable figure.
- A like sent as a post (`makePost` with a reply) would cost 3,781 + 520 = 4,301 on v7, so `like` saves about 1,500.
- Parsing a post's JSON costs about 0.8 gas per byte, against the 10 per byte its size already costs: an 8 KB post costs about 6,700 to parse. That's why post content stays in the JSON argument, where the contract can check it.
- Message content isn't parsed: a 50 KB message costs 4,722 + 500,210, so the contract's share barely grows.
- v6 couldn't send a post or message whose event came to more than 10 KB: idena-wasm caps an event's arguments at that size, and v6's events carried the content. v7's events never do, so content is limited only by the 3 MB payload limit and the block's gas (5,120,000 gas, or about 500 KB of content).

## Build

```
yarn install
yarn asbuild:release   # build/release/idena.social.wasm
```

The build uses `asb`, which bundles the AssemblyScript compiler version the idena SDK transforms are written for. Running `asc` 0.27 directly fails on current Node versions.

## Test

The tests run against [idena-contract-runner](https://github.com/idena-network/idena-contract-runner) on `localhost:3333`:

```
yarn test   # builds every target, then runs jest
```

`yarn asbuild` also builds:

- `build/test/idena.social.wasm`, in which every identity lookup fails, to test the placeholder identity event. Never deploy it.
- `build/proxy/release/idena.social.wasm`, from `tests/proxy`: a contract that forwards calls, to test that calls through another contract are refused.

## Changes from v6

v7 is a new contract, deployed at a new address. For clients:

- Events carry ids only, and the content comes from the transaction's payload. The `makePost` and `sendMessage` events have new layouts.
- `sendMessage` takes `{ _gasLimit }` and the content as raw bytes, with no `messageHash` or `encrypted` flag.
- New methods: `deletePost`, `like`, `unlike` and `sendPublicMessage`. Likes are no longer posts.
- `tipAmount` is in base units, not whole iDNA.
- Posts and messages can be sent with 0 iDNA.
- `_getIdentityGasLimit` is now `_gasLimit`, and defaults to 1,000,000 rather than 2,000,000.
- Calls through another contract are refused.

## License

[MIT](LICENCE)
