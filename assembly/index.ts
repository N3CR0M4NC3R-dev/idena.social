import {
    Address,
    Balance,
    Bytes,
    Context,
    Host,
    PersistentMap,
    models,
    storage,
    util,
} from 'idena-sdk-as';
import { Protobuf } from 'as-proto';

// Wasm gas the identity lookup itself may use. Test builds (`yarn asbuild:test`) set it to 1 with
// `--use TEST_IDENTITY_PROMISE_GAS=1`, which makes every lookup fail (a lookup always uses 1,000), so that the tests
// can check what happens then. Release builds never define it.
// @ts-ignore: TEST_IDENTITY_PROMISE_GAS only exists in test builds.
const IDENTITY_PROMISE_GAS: u32 = isDefined(TEST_IDENTITY_PROMISE_GAS) ? TEST_IDENTITY_PROMISE_GAS : 20_000;
// Wasm gas for the identity callback (`_getIdentity`), unless a call's `_gasLimit` says otherwise. The callback uses
// about 250,000 in the contract runner. Decoding the identity record costs about 30 more per byte of it, so even an
// oversized 2.3 KB record adds only about 70,000. Only gas actually used is charged, but the transaction's maxFee must
// cover the reservation.
const DEFAULT_CALLBACK_GAS: u32 = 1_000_000;

// Tips are in base units (1 iDNA = 10^18). 30 digits is 10^12 iDNA, far above the total supply, and always fits in a
// u128.
const MAX_TIP_DIGITS: i32 = 30;
// 19 digits always fit in a u64, and allow far more posts than will ever be made.
const MAX_ID_DIGITS: i32 = 19;

const ADDRESS_LENGTH: i32 = 20;

// The contract's storage. The maps are module constants and the counters have their own keys, rather than being fields
// of the contract class: every call and callback loads and parses the class's fields, and each map as a field added
// about 1,250 gas to every one of them.
//
// Each post's poster, keyed by post id (u64, little-endian), as a 20-byte address. A post exists while it has an entry:
// deletePost removes it, after which it can't be tipped, liked, replied to or reposted.
const posters = PersistentMap.withStringPrefix<u64, Address>('p:');
// Each address's identity as last looked up, keyed by lowercase 0x address (see identityKey). See packIdentity for the
// layout.
const identities = PersistentMap.withStringPrefix<Uint8Array, Uint8Array>('i:');
// The last post id and message id handed out, as u64 little-endian. Private and public messages share one sequence, so
// a message id is unique across both.
const LAST_POST_ID = 'postId';
const LAST_MESSAGE_ID = 'messageId';

class MakePostArgs {
    message: string = '';
    channelId: string = '';
    replyToPostId: string = '';
    repostPostId: string = '';
    media: string[] = [];
    mediaType: string[] = [];
    tags: string[] = [];
    _gasLimit: u32 = DEFAULT_CALLBACK_GAS;
}

class SendTipArgs {
    postId: string = '';
    tipAmount: string = '';
    _gasLimit: u32 = DEFAULT_CALLBACK_GAS;
}

class DeletePostArgs {
    postId: string = '';
}

// A message's content is the method's second argument, as raw bytes: the contract never parses it.
class SendMessageArgs {
    _gasLimit: u32 = DEFAULT_CALLBACK_GAS;
}

// Every method is refused when called by another contract rather than by a transaction sent straight to this one.
// The content of a post or message is read from the transaction's payload, which a contract-made call doesn't have.
// And the node puts a called contract's events in the outer transaction's receipt, where indexers don't say which
// contract emitted them: a contract could emit its own `deletePost` with someone else's post id, then call this one so
// that the transaction looks like a call to idena.social.
function requireDirectCall(): Address {
    const caller = Context.caller();
    util.assert(caller == Context.originalCaller(), 'calls through other contracts are not allowed');
    return caller;
}

// The contract never reads the amount sent with a call except in sendTip: idena-go gives a call that sends nothing a
// nil amount, and reading it fails the call on mainnet. iDNA sent with any other call stays in the contract for good.

// Decimal digits only: no sign, spaces or decimal point. Leading zeros are allowed.
function isDigits(value: string, maxLength: i32): bool {
    const length = value.length;
    if (length == 0 || length > maxLength) return false;
    for (let i = 0; i < length; i++) {
        const c = value.charCodeAt(i);
        if (c < 48 || c > 57) return false;
    }
    return true;
}

function parsePostId(value: string): u64 {
    util.assert(isDigits(value, MAX_ID_DIGITS), 'invalid post id');
    let id: u64 = 0;
    for (let i = 0; i < value.length; i++) id = id * 10 + u64(value.charCodeAt(i) - 48);
    return id;
}

function parseTipAmount(value: string): Balance {
    util.assert(isDigits(value, MAX_TIP_DIGITS), 'invalid tip amount');
    return Balance.fromString(value);
}

// Ids are u64 in storage and in calls, but go in events as 16 bytes (u128, little-endian), as in earlier versions, so
// that clients parse them the same way.
function idBytes(id: u64): Bytes {
    const bytes = new Uint8Array(16);
    new DataView(bytes.buffer).setUint64(0, id, true);
    return Bytes.fromBytes(bytes);
}

function nextId(key: string): u64 {
    const stored = storage.getBytes(key);
    const id: u64 = (stored == null ? 0 : Bytes.fromBytes(stored).toU64()) + 1;
    storage.setBytes(key, Bytes.fromU64(id));
    return id;
}

const NO_POSTER = Address.fromBytes(new Uint8Array(0));

// The post's poster. Fails if the post doesn't exist, which includes deleted posts.
function requirePost(id: u64): Address {
    const poster = posters.get(id, NO_POSTER);
    util.assert(poster.length == ADDRESS_LENGTH, 'non-existent post');
    return poster;
}

// The post a reply or repost refers to, as its event holds it: empty for none, otherwise the id in decimal without
// leading zeros. Fails unless the post exists.
function referencedPost(value: string): Bytes {
    if (value.length == 0) return Bytes.fromBytes(new Uint8Array(0));
    const id = parsePostId(value);
    requirePost(id);
    return Bytes.fromString(id.toString());
}

// The address as lowercase 0x hex, the form the mod contract's address keys take. Only writes pay for key bytes, and an
// identity is written at most once an epoch. The key is built straight into bytes: building it as a string and
// encoding that cost about 130 gas more, on every call.
function identityKey(address: Address): Uint8Array {
    const key = new Uint8Array(2 + ADDRESS_LENGTH * 2);
    key[0] = 0x30; // '0'
    key[1] = 0x78; // 'x'
    for (let i = 0; i < ADDRESS_LENGTH; i++) {
        key[2 + i * 2] = hexDigit(address[i] >> 4);
        key[3 + i * 2] = hexDigit(address[i] & 15);
    }
    return key;
}

function hexDigit(value: u8): u8 {
    return value < 10 ? 0x30 + value : 0x57 + value; // '0'-'9', 'a'-'f'
}

// An identity as stored in `i:`: the epoch it was looked up in (u16), its state (u8) and age (u16), then its stake
// (the rest: big-endian, as in the identity record). All numbers are little-endian.
const IDENTITY_HEADER_LENGTH: i32 = 5;

function packIdentity(epoch: u16, state: u32, age: u32, stake: Uint8Array): Uint8Array {
    const packed = new Uint8Array(IDENTITY_HEADER_LENGTH + stake.length);
    const view = new DataView(packed.buffer);
    view.setUint16(0, epoch, true);
    view.setUint8(2, u8(min(state, 255)));
    view.setUint16(3, u16(min(age, 65_535)), true);
    packed.set(stake, IDENTITY_HEADER_LENGTH);
    return packed;
}

// Emits the caller's identity after an action. An identity looked up this epoch comes from `i:`, in an `_identity`
// event. Otherwise it's looked up, and the callback emits it as an `identity` event.
function emitIdentity(address: Address, gasLimit: u32): void {
    const cached = identities.get(identityKey(address), new Uint8Array(0));
    if (cached.length >= IDENTITY_HEADER_LENGTH) {
        const view = new DataView(cached.buffer);
        if (view.getUint16(0, true) == Context.epoch()) {
            Host.emitEvent('_identity', [
                address,
                Bytes.fromBytes(cached.slice(IDENTITY_HEADER_LENGTH)),
                Bytes.fromU32(view.getUint8(2)),
                Bytes.fromU32(view.getUint16(3, true)),
            ]);
            return;
        }
    }
    Host.createGetIdentityPromise(address, IDENTITY_PROMISE_GAS).then('_getIdentity', [address], Balance.Zero, gasLimit);
}

export class IdenaSocial {
    // The class keeps no fields (see the storage above). The constructor is what makes the SDK export `deploy`.
    constructor() {}

    makePost(args: MakePostArgs): void {
        const caller = requireDirectCall();
        // Posts the UI would hide anyway are refused, so that nobody pays for them.
        util.assert(args.message.length > 0 || args.media.length > 0, 'post has no message or media');
        util.assert(args.media.length == args.mediaType.length, 'media and mediaType lengths differ');
        const replyToPostId = referencedPost(args.replyToPostId);
        const repostPostId = referencedPost(args.repostPostId);

        const postId = nextId(LAST_POST_ID);
        posters.set(postId, caller);

        // The content (message, media, mediaType, tags) is only in the transaction's payload.
        Host.emitEvent('makePost', [caller, idBytes(postId), Bytes.fromString(args.channelId), replyToPostId, repostPostId]);
        emitIdentity(caller, args._gasLimit);
    }

    deletePost(args: DeletePostArgs): void {
        const caller = requireDirectCall();
        const postId = parsePostId(args.postId);
        util.assert(requirePost(postId) == caller, 'only the poster can delete a post');

        posters.delete(postId);
        Host.emitEvent('deletePost', [caller, idBytes(postId)]);
    }

    // Likes are only events: the contract doesn't record who liked what, so it can't stop repeated likes or unliking a
    // post that wasn't liked. A client counts each address's last like or unlike of a post.
    like(postId: u64, _gasLimit: u32 = DEFAULT_CALLBACK_GAS): void {
        const caller = requireDirectCall();
        requirePost(postId);

        Host.emitEvent('like', [caller, idBytes(postId)]);
        emitIdentity(caller, _gasLimit);
    }

    unlike(postId: u64): void {
        const caller = requireDirectCall();
        Host.emitEvent('unlike', [caller, idBytes(postId)]);
    }

    sendTip(args: SendTipArgs): void {
        const caller = requireDirectCall();
        const postId = parsePostId(args.postId);
        const poster = requirePost(postId);
        const tipAmount = parseTipAmount(args.tipAmount);
        util.assert(tipAmount > Balance.Zero, 'cannot tip nothing');

        const payAmount = Context.payAmount();
        // Whatever is sent beyond the tip stays in the contract, so this check is what keeps a tip from paying out
        // another tipper's leftover.
        util.assert(tipAmount <= payAmount, 'cannot tip more than sent');

        Host.createTransferPromise(poster, tipAmount);
        Host.emitEvent('sendTip', [caller, poster, idBytes(postId), Bytes.fromBytes(tipAmount.toBytes()), Bytes.fromBytes(payAmount.toBytes())]);
        emitIdentity(caller, args._gasLimit);
    }

    // `content` is the encrypted message, in a format the UI defines. The contract never parses it.
    sendMessage(args: SendMessageArgs, content: Uint8Array): void {
        emitMessage('sendMessage', args, content);
    }

    // Like sendMessage, but `content` isn't encrypted: anyone can read it.
    sendPublicMessage(args: SendMessageArgs, content: Uint8Array): void {
        emitMessage('sendPublicMessage', args, content);
    }

    @privateMethod
    _getIdentity(address: Address): void {
        const result = Host.promiseResult();
        if (result.failed()) {
            // A placeholder (state Undefined), so that the action still has an identity event. It isn't stored: a
            // lookup that failed once mustn't make the identity Undefined for the rest of the epoch.
            Host.emitEvent('identity', [address, Bytes.fromBytes(new Uint8Array(0)), Bytes.fromU32(0), Bytes.fromU32(0)]);
            return;
        }

        const identity = Protobuf.decode<models.ProtoStateIdentity>(result.data, models.ProtoStateIdentity.decode);
        const epoch = Context.epoch();
        const age: u32 = identity.birthday == 0 || identity.birthday > u32(epoch) ? 0 : u32(epoch) - identity.birthday;

        identities.set(identityKey(address), packIdentity(epoch, identity.state, age, identity.stake));
        Host.emitEvent('identity', [address, Bytes.fromBytes(identity.stake), Bytes.fromU32(identity.state), Bytes.fromU32(age)]);
    }
}

function emitMessage(event: string, args: SendMessageArgs, content: Uint8Array): void {
    const caller = requireDirectCall();
    util.assert(content.length > 0, 'message has no content');

    Host.emitEvent(event, [caller, idBytes(nextId(LAST_MESSAGE_ID))]);
    emitIdentity(caller, args._gasLimit);
}
