# When do delivery creations and returns switch to version 4? (#628)

After production has the [creation reader](616-delivery-created-reader.md) and the [return reader](582-return-reader.md), every new creation and return uses version 4, so group retirement can extend the same return writer. A send sets no deadline until the server can enforce it, and [#593](https://github.com/politburo/politburo/issues/593) owns the message writer. On [rollback](../design/delivery-and-wake.md#a-limit-on-collecting-a-message), keep both readers and every applied schema step, including step 30 after [#624](https://github.com/politburo/politburo/pull/624) opens even an empty workspace, as well as any later reader requirements.

Decided by the owners for [#628](https://github.com/politburo/politburo/issues/628), 30 Dec 2026.
