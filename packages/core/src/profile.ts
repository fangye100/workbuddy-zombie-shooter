interface ProfileObserver {
  start(name: string): void;
  end(): void;
}

type ProfileRealm = typeof globalThis & { __aetherProfile?: ProfileObserver };
const realm: ProfileRealm = globalThis;

/** Synchronous, optional diagnostic regions. Pair calls in the same turn with try/finally. */
export const profile = {
  start(name = '(未命名)'): void {
    realm.__aetherProfile?.start(name);
  },
  end(): void {
    realm.__aetherProfile?.end();
  },
};
