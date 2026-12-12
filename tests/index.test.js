const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { ContractRunnerProvider, ContractArgumentFormat } = require('idena-sdk-tests');

// Needs idena-contract-runner listening on localhost:3333.
const provider = ContractRunnerProvider.create('http://localhost:3333', '');

const MAX_FEE = '9999';
// The runner's first validation ceremony is in 2099, so every test runs in epoch 0.
const EPOCH = 0;
const IDNA = 10n ** 18n;
const DEFAULT_CALLBACK_GAS = 1_000_000;

const randomAddress = () => `0x${crypto.randomBytes(20).toString('hex')}`;
const bytesOf = (hex) => Buffer.from(hex.replace(/^0x/, ''), 'hex');
const hexOf = (bytes) => `0x${Buffer.from(bytes).toString('hex')}`;
const textOf = (hex) => bytesOf(hex).toString();
const u32Of = (hex) => bytesOf(hex).readUInt32LE(0);
// Amounts in events are 16 bytes, big-endian.
const amountOf = (hex) => BigInt(hex);

// Ids go in events as 16 bytes, little-endian.
function idOf(hex) {
    const bytes = bytesOf(hex);
    expect(bytes.length).toBe(16);
    return Number(bytes.readBigUInt64LE(0) + (bytes.readBigUInt64LE(8) << 64n));
}

// A post's key in 'p:': its id as 8 bytes, little-endian.
function idKey(id) {
    const key = Buffer.alloc(8);
    key.writeBigUInt64LE(BigInt(id));
    return key;
}

const wasmPath = (...parts) => path.join(__dirname, '..', 'build', ...parts);

// Starts a fresh chain unless `alongside` is set, for a contract deployed next to one already there.
async function deploy(file, { alongside = false } = {}) {
    if (!alongside) {
        await provider.Chain.generateBlocks(1);
        await provider.Chain.resetTo(2);
    }

    const tx = await provider.Contract.deploy('0', MAX_FEE, fs.readFileSync(file), Buffer.from(''));
    await provider.Chain.generateBlocks(1);
    const receipt = await provider.Chain.receipt(tx);
    expect(receipt.success).toBe(true);
    return receipt.contract;
}

const godAddress = async () => (await provider.Chain.godAddress()).toLowerCase();

const json = (value, index = 0) => ({ index, format: ContractArgumentFormat.String, value: JSON.stringify(value) });
const u64 = (value, index = 0) => ({ index, format: ContractArgumentFormat.Uint64, value: String(value) });
const hex = (bytes, index = 0) => ({ index, format: ContractArgumentFormat.Hex, value: hexOf(bytes) });

async function send(contract, method, args, amount = '0', maxFee = MAX_FEE) {
    const tx = await provider.Contract.call(contract, method, amount, maxFee, args);
    await provider.Chain.generateBlocks(1);
    return provider.Chain.receipt(tx);
}

const makePost = (contract, args) => send(contract, 'makePost', [json(args)]);
const deletePost = (contract, postId) => send(contract, 'deletePost', [json({ postId: String(postId) })]);
const like = (contract, postId) => send(contract, 'like', [u64(postId)]);
const unlike = (contract, postId) => send(contract, 'unlike', [u64(postId)]);
const sendTip = (contract, args, amount) => send(contract, 'sendTip', [json(args)], amount);
const sendMessage = (contract, content, args = {}) => send(contract, 'sendMessage', [json(args), hex(content, 1)]);
const sendPublicMessage = (contract, content, args = {}) => send(contract, 'sendPublicMessage', [json(args), hex(content, 1)]);

// A failing callback doesn't fail the transaction, so a receipt can report success while the callback failed. This
// collects errors from the call and every callback it triggered.
function errorsOf(receipt) {
    const errors = [];
    const walk = (result) => {
        if (!result) return;
        if (result.error) errors.push(result.error);
        (result.subActionResults || []).forEach(walk);
    };
    if (receipt.error) errors.push(receipt.error);
    walk(receipt.actionResult);
    return errors;
}

// Identity lookups the call made.
function identityLookupsOf(receipt) {
    const IDENTITY_PROMISE = 5;
    return (receipt.actionResult?.subActionResults || []).filter((sub) => sub.inputAction.actionType === IDENTITY_PROMISE).length;
}

// The args of each event with this name. The runner doesn't enable consensus Upgrade 12, so events emitted in a nested
// callback can be reported twice; mainnet reports them once.
function eventsOf(receipt, name) {
    const seen = new Set();
    return (receipt.events || [])
        .filter((event) => event.event === name)
        .filter((event) => {
            const key = JSON.stringify(event.args);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        })
        .map((event) => event.args);
}

const eventNames = (receipt) => [...new Set((receipt.events || []).map((event) => event.event))];

async function expectFailure(receiptPromise, error) {
    const receipt = await receiptPromise;
    expect(receipt.success).toBe(false);
    expect(receipt.error).toContain(error);
    return receipt;
}

async function readOrNull(read) {
    try {
        return await read();
    } catch (error) {
        if (error.message === 'data is nil') return null;
        throw error;
    }
}

const readPoster = (contract, postId) => readOrNull(() => provider.Contract.readMap(contract, 'p:', hexOf(idKey(postId)), 'hex'));
// 'i:' is keyed by lowercase 0x address, as text.
const readIdentity = (contract, address) => readOrNull(() => provider.Contract.readMap(contract, 'i:', hexOf(Buffer.from(address)), 'hex'));
const readCounter = async (contract, key) => {
    const value = await readOrNull(() => provider.Contract.readData(contract, key, 'hex'));
    return value === null ? null : Number(bytesOf(value).readBigUInt64LE(0));
};

// setContractData takes the key as a string, so only ids whose bytes are all below 0x80 can be seeded this way.
const seedPoster = (contract, postId, poster) =>
    provider.Chain.setContractData(contract, `p:${String.fromCharCode(...idKey(postId))}`, poster, 'hex');

// The identity cache's layout: epoch (u16), state (u8), age (u16), then stake. Little-endian.
function parseIdentity(hexValue) {
    const bytes = bytesOf(hexValue);
    return { epoch: bytes.readUInt16LE(0), state: bytes.readUInt8(2), age: bytes.readUInt16LE(3), stake: hexOf(bytes.subarray(5)) };
}
function packIdentity({ epoch, state, age, stake }) {
    const header = Buffer.alloc(5);
    header.writeUInt16LE(epoch, 0);
    header.writeUInt8(state, 2);
    header.writeUInt16LE(age, 3);
    return hexOf(Buffer.concat([header, bytesOf(stake)]));
}
const seedIdentity = (contract, address, identity) =>
    provider.Chain.setContractData(contract, `i:${address}`, packIdentity(identity), 'hex');

describe('release build', () => {
    let contract;
    let god;

    beforeEach(async () => {
        contract = await deploy(wasmPath('release', 'idena.social.wasm'));
        god = await godAddress();
    });

    describe('makePost', () => {
        it('makes a post, with only ids in its event', async () => {
            const receipt = await makePost(contract, {
                channelId: 'general',
                message: 'test message',
                media: ['ipfs://000000000000000000000000000', 'ipfs://11111111111111111111111111'],
                mediaType: ['image/jpeg', 'video/mp4'],
                tags: ['0x12345'],
            });
            expect(errorsOf(receipt)).toEqual([]);

            const [args] = eventsOf(receipt, 'makePost');
            expect(args).toHaveLength(5);
            expect(args[0]).toBe(god);
            expect(idOf(args[1])).toBe(1);
            expect(textOf(args[2])).toBe('general');
            expect(args[3]).toBe('0x');
            expect(args[4]).toBe('0x');

            expect(await readPoster(contract, 1)).toBe(god);
            expect(await readCounter(contract, 'postId')).toBe(1);
        });

        it('numbers posts in order', async () => {
            for (const id of [1, 2, 3]) {
                const receipt = await makePost(contract, { message: `post ${id}` });
                expect(idOf(eventsOf(receipt, 'makePost')[0][1])).toBe(id);
            }
            expect(await readCounter(contract, 'postId')).toBe(3);
        });

        it('makes a post with media and no message', async () => {
            const receipt = await makePost(contract, { media: ['ipfs://0000'], mediaType: ['image/png'] });
            expect(errorsOf(receipt)).toEqual([]);
            expect(eventsOf(receipt, 'makePost')).toHaveLength(1);
        });

        it('replies to and reposts posts that exist, with ids in decimal without leading zeros', async () => {
            await makePost(contract, { message: 'first' });
            await makePost(contract, { message: 'second' });

            const receipt = await makePost(contract, { message: 'reply', replyToPostId: '01', repostPostId: '2' });
            expect(errorsOf(receipt)).toEqual([]);
            const [args] = eventsOf(receipt, 'makePost');
            expect(textOf(args[3])).toBe('1');
            expect(textOf(args[4])).toBe('2');
        });

        it('rejects posts the UI would hide', async () => {
            await makePost(contract, { message: 'first' });
            const cases = [
                [{}, 'post has no message or media'],
                [{ message: '', channelId: 'general' }, 'post has no message or media'],
                [{ message: 'x', media: ['ipfs://0000'] }, 'media and mediaType lengths differ'],
                [{ media: ['ipfs://0000', 'ipfs://1111'], mediaType: ['image/png'] }, 'media and mediaType lengths differ'],
                [{ message: 'x', replyToPostId: '2' }, 'non-existent post'],
                [{ message: 'x', replyToPostId: '0' }, 'non-existent post'],
                [{ message: 'x', repostPostId: '2' }, 'non-existent post'],
                ...['abc', '-1', '+1', '1.0', ' 1', '1 ', '0x1', '1e3', '1'.repeat(20)].map((id) => [{ message: 'x', replyToPostId: id }, 'invalid post id']),
                [{ message: 'x', repostPostId: 'abc' }, 'invalid post id'],
                // Tags aren't used yet (a planned feature), but must be a list of strings.
                [{ message: 'x', tags: 'abc' }, 'tags is not an array'],
                [{ message: 'x', tags: { a: 'b' } }, 'tags is not an array'],
                [{ message: 'x', tags: [1] }, 'is not a string'],
            ];
            for (const [args, error] of cases) {
                await expectFailure(makePost(contract, args), error);
            }
            expect(await readCounter(contract, 'postId')).toBe(1);
        });
    });

    describe('deletePost', () => {
        beforeEach(async () => {
            await makePost(contract, { message: 'first' });
        });

        it("deletes the caller's post, without an identity lookup", async () => {
            const receipt = await deletePost(contract, 1);
            expect(errorsOf(receipt)).toEqual([]);
            expect(eventNames(receipt)).toEqual(['deletePost']);
            const [args] = eventsOf(receipt, 'deletePost');
            expect(args).toHaveLength(2);
            expect(args[0]).toBe(god);
            expect(idOf(args[1])).toBe(1);
            expect(identityLookupsOf(receipt)).toBe(0);
            expect(await readPoster(contract, 1)).toBeNull();
        });

        it("rejects deleting someone else's post", async () => {
            const poster = randomAddress();
            await seedPoster(contract, 1, poster);

            await expectFailure(deletePost(contract, 1), 'only the poster can delete a post');
            expect(await readPoster(contract, 1)).toBe(poster);
        });

        it('rejects deleting a post that does not exist', async () => {
            await expectFailure(deletePost(contract, 2), 'non-existent post');
            await expectFailure(send(contract, 'deletePost', [json({ postId: 'one' })]), 'invalid post id');
            await deletePost(contract, 1);
            await expectFailure(deletePost(contract, 1), 'non-existent post');
        });

        it('stops tips, likes, replies and reposts to the deleted post', async () => {
            await deletePost(contract, 1);

            await expectFailure(sendTip(contract, { postId: '1', tipAmount: IDNA.toString() }, '1'), 'non-existent post');
            await expectFailure(like(contract, 1), 'non-existent post');
            await expectFailure(makePost(contract, { message: 'reply', replyToPostId: '1' }), 'non-existent post');
            await expectFailure(makePost(contract, { message: 'repost', repostPostId: '1' }), 'non-existent post');
        });
    });

    describe('like and unlike', () => {
        beforeEach(async () => {
            await makePost(contract, { message: 'first' });
        });

        it('likes a post without storing anything', async () => {
            const receipt = await like(contract, 1);
            expect(errorsOf(receipt)).toEqual([]);
            const [args] = eventsOf(receipt, 'like');
            expect(args).toHaveLength(2);
            expect(args[0]).toBe(god);
            expect(idOf(args[1])).toBe(1);
            expect(eventsOf(receipt, '_identity')).toHaveLength(1);

            expect(await readCounter(contract, 'postId')).toBe(1);
            expect(await readPoster(contract, 2)).toBeNull();
        });

        it('rejects liking a post that does not exist', async () => {
            await expectFailure(like(contract, 2), 'non-existent post');
            await expectFailure(like(contract, 0), 'non-existent post');
        });

        it('unlikes with no check, identity lookup or storage', async () => {
            const receipt = await unlike(contract, 99);
            expect(errorsOf(receipt)).toEqual([]);
            expect(eventNames(receipt)).toEqual(['unlike']);
            const [args] = eventsOf(receipt, 'unlike');
            expect(args).toHaveLength(2);
            expect(args[0]).toBe(god);
            expect(idOf(args[1])).toBe(99);
            expect(identityLookupsOf(receipt)).toBe(0);
        });
    });

    describe('sendTip', () => {
        let poster;

        beforeEach(async () => {
            await makePost(contract, { message: 'first' });
            poster = randomAddress();
            await seedPoster(contract, 1, poster);
        });

        const balanceOf = async (address) => Number(await provider.Chain.balance(address));

        it('sends the tip, in base units, to the poster', async () => {
            const tip = (3n * IDNA) / 2n;
            const receipt = await sendTip(contract, { postId: '1', tipAmount: tip.toString() }, '2');
            expect(errorsOf(receipt)).toEqual([]);

            const [args] = eventsOf(receipt, 'sendTip');
            expect(args).toHaveLength(5);
            expect(args[0]).toBe(god);
            expect(args[1]).toBe(poster);
            expect(idOf(args[2])).toBe(1);
            expect(amountOf(args[3])).toBe(tip);
            expect(amountOf(args[4])).toBe(2n * IDNA);
            expect(eventsOf(receipt, '_identity')).toHaveLength(1);

            expect(await balanceOf(poster)).toBe(1.5);
            expect(await balanceOf(contract)).toBe(0.5);
        });

        it('accepts up to 30 digits, with leading zeros', async () => {
            let receipt = await sendTip(contract, { postId: '1', tipAmount: `${'0'.repeat(29)}1` }, '1');
            expect(errorsOf(receipt)).toEqual([]);
            expect(amountOf(eventsOf(receipt, 'sendTip')[0][3])).toBe(1n);

            // 10^29 base units parse without overflowing, then are more than was sent.
            await expectFailure(sendTip(contract, { postId: '1', tipAmount: `1${'0'.repeat(29)}` }, '1'), 'cannot tip more than sent');
        });

        it('rejects tip amounts that are not whole base units', async () => {
            for (const tipAmount of ['1.5', '0.5', '-1', '+1', ' 1', '1 ', '1e18', '0x10', '', '1'.repeat(31)]) {
                await expectFailure(sendTip(contract, { postId: '1', tipAmount }, '2'), 'invalid tip amount');
            }
            await expectFailure(sendTip(contract, { postId: '1', tipAmount: '0' }, '1'), 'cannot tip nothing');
        });

        it('never transfers more than was sent', async () => {
            // Leaves 2 iDNA in the contract.
            await sendTip(contract, { postId: '1', tipAmount: IDNA.toString() }, '3');
            expect(await balanceOf(contract)).toBe(2);

            // The contract holds enough to cover this, but the caller didn't send it.
            await expectFailure(sendTip(contract, { postId: '1', tipAmount: (3n * IDNA).toString() }, '2'), 'cannot tip more than sent');
            expect(await balanceOf(poster)).toBe(1);
            expect(await balanceOf(contract)).toBe(2);
        });

        it('rejects tips to posts that do not exist', async () => {
            await expectFailure(sendTip(contract, { postId: '2', tipAmount: IDNA.toString() }, '1'), 'non-existent post');
            await expectFailure(sendTip(contract, { postId: '0', tipAmount: IDNA.toString() }, '1'), 'non-existent post');
            await expectFailure(sendTip(contract, { postId: 'abc', tipAmount: IDNA.toString() }, '1'), 'invalid post id');
        });
    });

    describe('messages', () => {
        it('sends a message, with only ids in its event', async () => {
            const receipt = await sendMessage(contract, [1, 2, 3]);
            expect(errorsOf(receipt)).toEqual([]);
            const [args] = eventsOf(receipt, 'sendMessage');
            expect(args).toHaveLength(2);
            expect(args[0]).toBe(god);
            expect(idOf(args[1])).toBe(1);
            expect(eventsOf(receipt, 'identity')).toHaveLength(1);
        });

        it('sends a public message', async () => {
            const receipt = await sendPublicMessage(contract, Buffer.from('{"text":"hello"}'));
            expect(errorsOf(receipt)).toEqual([]);
            const [args] = eventsOf(receipt, 'sendPublicMessage');
            expect(args).toHaveLength(2);
            expect(args[0]).toBe(god);
            expect(idOf(args[1])).toBe(1);
            expect(eventsOf(receipt, 'sendMessage')).toHaveLength(0);
            expect(eventsOf(receipt, 'identity')).toHaveLength(1);
        });

        it('numbers private and public messages in one sequence', async () => {
            const ids = [];
            for (const method of [sendMessage, sendPublicMessage, sendMessage, sendPublicMessage]) {
                const receipt = await method(contract, [7]);
                ids.push(idOf(receipt.events.find((event) => event.event.startsWith('send')).args[1]));
            }
            expect(ids).toEqual([1, 2, 3, 4]);
            expect(await readCounter(contract, 'messageId')).toBe(4);
        });

        it('never parses the content', async () => {
            for (const content of [[0xff, 0xfe, 0x00], Buffer.from('{"not":"closed"'), crypto.randomBytes(1000)]) {
                expect(errorsOf(await sendMessage(contract, content))).toEqual([]);
                expect(errorsOf(await sendPublicMessage(contract, content))).toEqual([]);
            }
        });

        it('rejects a message without content', async () => {
            for (const method of ['sendMessage', 'sendPublicMessage']) {
                let receipt = await send(contract, method, [json({}), hex([], 1)]);
                expect(receipt.success).toBe(false);
                receipt = await send(contract, method, [json({})]);
                expect(receipt.success).toBe(false);
            }
        });

        it('costs almost the same contract gas whatever the size, which only adds transaction size', async () => {
            await sendMessage(contract, [1]); // looks up the identity
            const small = await sendMessage(contract, crypto.randomBytes(100));
            const large = await sendMessage(contract, crypto.randomBytes(50_000));
            expect(errorsOf(large)).toEqual([]);
            // The transaction's size costs 10 gas a byte: 499,000 more here. The contract adds well under 1% of that.
            expect(large.gasUsed - small.gasUsed).toBeLessThan(5_000);
        });
    });

    describe('identity', () => {
        it('looks up the identity on the first action of the epoch, then reads it from storage', async () => {
            // The runner can't set an identity's state for a lookup to find (its chain_setIdentity isn't committed), so
            // this checks that what's stored matches what was looked up; the next test covers other values.
            let receipt = await makePost(contract, { message: 'first' });
            expect(errorsOf(receipt)).toEqual([]);
            expect(identityLookupsOf(receipt)).toBe(1);
            expect(eventsOf(receipt, '_identity')).toHaveLength(0);
            const [looked] = eventsOf(receipt, 'identity');
            expect(looked).toHaveLength(4);
            expect(looked[0]).toBe(god);
            expect(bytesOf(looked[2])).toHaveLength(4);
            expect(bytesOf(looked[3])).toHaveLength(4);

            const stored = parseIdentity(await readIdentity(contract, god));
            expect(stored).toEqual({ epoch: EPOCH, state: u32Of(looked[2]), age: u32Of(looked[3]), stake: looked[1] });

            receipt = await makePost(contract, { message: 'second' });
            expect(identityLookupsOf(receipt)).toBe(0);
            expect(eventsOf(receipt, 'identity')).toHaveLength(0);
            expect(eventsOf(receipt, '_identity')).toEqual([looked]);
        });

        it('looks the identity up again once the stored one is from another epoch', async () => {
            // The runner stays in epoch 0, so an identity stored in any other epoch stands in for one from a past epoch.
            await seedIdentity(contract, god, { epoch: EPOCH + 1, state: 3, age: 5, stake: '0x01' });

            const receipt = await makePost(contract, { message: 'first' });
            expect(identityLookupsOf(receipt)).toBe(1);
            expect(eventsOf(receipt, 'identity')).toHaveLength(1);
            expect(parseIdentity(await readIdentity(contract, god)).epoch).toBe(EPOCH);
        });

        it('reads a stored identity back as it was stored', async () => {
            await seedIdentity(contract, god, { epoch: EPOCH, state: 3, age: 300, stake: '0x0de0b6b3a7640000' });

            const receipt = await makePost(contract, { message: 'first' });
            const [args] = eventsOf(receipt, '_identity');
            expect(args).toEqual([god, '0x0de0b6b3a7640000', hexOf([3, 0, 0, 0]), hexOf([44, 1, 0, 0])]);
        });

        it('follows every action that can carry content, a tip or a like', async () => {
            await makePost(contract, { message: 'first' });
            const receipts = [
                await like(contract, 1),
                await sendTip(contract, { postId: '1', tipAmount: '1' }, '1'),
                await sendMessage(contract, [1]),
                await sendPublicMessage(contract, [1]),
            ];
            for (const receipt of receipts) {
                expect(errorsOf(receipt)).toEqual([]);
                expect(eventsOf(receipt, '_identity')).toHaveLength(1);
            }
        });

        it('gives the callback the gas the call asks for', async () => {
            let receipt = await makePost(contract, { message: 'first', _gasLimit: 600_000 });
            const callback = receipt.actionResult.subActionResults.find((sub) => sub.inputAction.method === '_getIdentity');
            expect(callback.inputAction.gasLimit).toBe(600_000);
            expect(eventsOf(receipt, 'identity')).toHaveLength(1);

            // Too short to be a stored identity, so the next action looks it up again.
            await provider.Chain.setContractData(contract, `i:${god}`, '0x00', 'hex');
            receipt = await makePost(contract, { message: 'second' });
            const defaultCallback = receipt.actionResult.subActionResults.find((sub) => sub.inputAction.method === '_getIdentity');
            expect(defaultCallback.inputAction.gasLimit).toBe(DEFAULT_CALLBACK_GAS);
            expect(defaultCallback.gasUsed).toBeLessThan(DEFAULT_CALLBACK_GAS / 3);
        });

        it('keeps the action when the callback runs out of gas, without an identity event', async () => {
            const receipt = await makePost(contract, { message: 'first', _gasLimit: 10_000 });
            expect(receipt.success).toBe(true);
            expect(errorsOf(receipt).length).toBeGreaterThan(0);
            expect(eventsOf(receipt, 'makePost')).toHaveLength(1);
            expect(eventsOf(receipt, 'identity')).toHaveLength(0);
            expect(await readIdentity(contract, god)).toBeNull();
        });

        it('rejects direct calls to the callback', async () => {
            const receipt = await send(contract, '_getIdentity', [hex(bytesOf(god))]);
            // The VM refuses '_' methods outside a callback; @privateMethod is a second guard behind it.
            expect(receipt.success).toBe(false);
            expect(receipt.error).toContain('direct call to promise callback is forbidden');
            expect(await readIdentity(contract, god)).toBeNull();
        });
    });

    describe('calls through another contract', () => {
        let proxy;

        beforeEach(async () => {
            await makePost(contract, { message: 'first' });
            proxy = await deploy(wasmPath('proxy', 'release', 'idena.social.wasm'), { alongside: true });
        });

        const forward = (method, arg0, arg1 = Buffer.alloc(0)) =>
            send(proxy, 'forward', [hex(bytesOf(contract), 0), { index: 1, format: ContractArgumentFormat.String, value: method }, hex(arg0, 2), hex(arg1, 3)]);
        const jsonBytes = (value) => Buffer.from(JSON.stringify(value));

        it('are rejected for every method', async () => {
            const calls = [
                ['makePost', jsonBytes({ message: 'forged' })],
                ['deletePost', jsonBytes({ postId: '1' })],
                ['like', idKey(1)],
                ['unlike', idKey(1)],
                ['sendTip', jsonBytes({ postId: '1', tipAmount: '1' })],
                ['sendMessage', jsonBytes({}), Buffer.from([1, 2, 3])],
                ['sendPublicMessage', jsonBytes({}), Buffer.from([1, 2, 3])],
            ];
            for (const [method, arg0, arg1] of calls) {
                const receipt = await forward(method, arg0, arg1);
                expect(errorsOf(receipt)).toContainEqual(expect.stringContaining('calls through other contracts are not allowed'));
                expect((receipt.events || []).filter((event) => event.contract === contract)).toEqual([]);
            }
            expect(await readPoster(contract, 1)).toBe(god);
            expect(await readCounter(contract, 'postId')).toBe(1);
        });
    });

    it('keeps no fields in the contract class', async () => {
        await makePost(contract, { message: 'first' });
        await sendMessage(contract, [1]);
        // Every call and callback loads and parses the class's fields, so the storage lives under its own keys instead.
        expect(await provider.Contract.readData(contract, 'STATE', 'string')).toBe('{}');
    });

    it('uses no more gas than budgeted', async () => {
        // The figures in the README, with some headroom. Contract gas only: the transaction's size adds 10 gas a byte.
        const first = await makePost(contract, { message: 'The quick brown fox jumps over the lazy dog' });
        const gas = {
            firstPostOfEpoch: first.gasUsed,
            post: (await makePost(contract, { message: 'The quick brown fox jumps over the lazy dog' })).gasUsed,
            reply: (await makePost(contract, { message: 'The quick brown fox jumps over the lazy dog', replyToPostId: '1' })).gasUsed,
            like: (await like(contract, 1)).gasUsed,
            unlike: (await unlike(contract, 1)).gasUsed,
            tip: (await sendTip(contract, { postId: '1', tipAmount: IDNA.toString() }, '1')).gasUsed,
            message: (await sendMessage(contract, crypto.randomBytes(1000))).gasUsed,
            publicMessage: (await sendPublicMessage(contract, crypto.randomBytes(1000))).gasUsed,
            deletePost: (await deletePost(contract, 2)).gasUsed,
        };
        expect(gas).toEqual({
            firstPostOfEpoch: expect.toBeWithin(0, 9_000),
            post: expect.toBeWithin(0, 4_000),
            reply: expect.toBeWithin(0, 4_200),
            like: expect.toBeWithin(0, 3_000),
            unlike: expect.toBeWithin(0, 2_000),
            tip: expect.toBeWithin(0, 5_000),
            message: expect.toBeWithin(0, 3_200),
            publicMessage: expect.toBeWithin(0, 3_300),
            deletePost: expect.toBeWithin(0, 2_300),
        });
    });
});

describe('test build: every identity lookup fails', () => {
    let contract;
    let god;

    beforeEach(async () => {
        contract = await deploy(wasmPath('test', 'idena.social.wasm'));
        god = await godAddress();
    });

    it('emits a placeholder identity and stores nothing', async () => {
        let receipt = await makePost(contract, { message: 'first' });
        expect(receipt.success).toBe(true);
        expect(identityLookupsOf(receipt)).toBe(1);
        expect(eventsOf(receipt, 'identity')).toEqual([[god, '0x', hexOf([0, 0, 0, 0]), hexOf([0, 0, 0, 0])]]);
        expect(await readIdentity(contract, god)).toBeNull();

        // Not stored, so the next action looks it up again.
        receipt = await like(contract, 1);
        expect(identityLookupsOf(receipt)).toBe(1);
        expect(eventsOf(receipt, 'identity')).toHaveLength(1);
    });
});

expect.extend({
    toBeWithin(received, floor, ceiling) {
        const pass = received >= floor && received <= ceiling;
        return { pass, message: () => `expected ${received} ${pass ? 'not ' : ''}to be within ${floor} and ${ceiling}` };
    },
});
