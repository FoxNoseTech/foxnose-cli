import type { KeyringLike } from '../../src/auth/storage.js';

/** An in-memory keychain whose reads and writes can be made to fail and recover. */
export function fakeKeyring() {
  const data = new Map<string, string>();
  const calls: string[] = [];
  const controls = { failSet: false, failGet: false };
  const keyring: KeyringLike = {
    Entry: class {
      constructor(
        private service: string,
        private account: string,
      ) {}
      private k() {
        return `${this.service}/${this.account}`;
      }
      setPassword(p: string) {
        calls.push('set');
        if (controls.failSet) throw new Error('keychain locked');
        data.set(this.k(), p);
      }
      getPassword() {
        if (controls.failGet) throw new Error('keychain locked');
        return data.get(this.k()) ?? null;
      }
      deletePassword() {
        return data.delete(this.k());
      }
    },
  };
  return { keyring, data, calls, controls };
}
