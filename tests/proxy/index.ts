import { Address, Balance, Bytes, Host } from 'idena-sdk-as';

// For the tests only: calls a method of another contract, so that the call comes from a contract (this one) rather than
// from a transaction sent straight to the target. `arg1` is only passed on when it isn't empty.
export class Proxy {
    constructor() {}

    forward(contract: Address, method: string, arg0: Uint8Array, arg1: Uint8Array = new Uint8Array(0)): void {
        const args: Bytes[] = [Bytes.fromBytes(arg0)];
        if (arg1.length > 0) args.push(Bytes.fromBytes(arg1));
        Host.createCallFunctionPromise(contract, method, args, Balance.Zero, 5_000_000);
    }
}
