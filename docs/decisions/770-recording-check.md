# How should a recording check report sign-in data? (#770)

Check the [fixed sample](680-safe-recording.md) before rendering. The source check rejects the four-byte invite prefix on its own. Compressed pictures and videos can contain those bytes by chance. That may explain an earlier recording failure, but the cause was never confirmed.

In compressed files, refuse the prefix followed by at least 16 consecutive base64url characters, ignoring case. Keep every other refusal rule and stop before upload. Check the entire file list first so a recording error can name the file from the expected list and the matching rule without repeating arbitrary filenames, matched bytes or nearby text.

Decided by the [local lead](https://github.com/politburo/politburo/pull/767#issuecomment-8301012990), 2 Jan 2027.
