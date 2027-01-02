# Does Web Push need a cryptography library? (#636 part 1)

Use Web Crypto for [push signing and encryption](../design/web-view.md#push-notifications) without adding a runtime dependency. On 2 Jan 2027, the [local lead’s check](https://github.com/politburo/politburo/issues/636#issuecomment-8298997917) ran with `pnpm exec vitest run web-push/web-crypto.test.ts` in Node 24.22.3 and the Workers pool. Both verified the published VAPID signature, signed and verified an in-memory request, reproduced the published encrypted body and decrypted a synthetic notice.
