# What binds Continue to the browser? (#631)

Give the browser a random five-minute key in a Secure, HttpOnly, host-only SameSite=Lax cookie with no sign-in powers. Check one HMAC-SHA-256 proof of the link under the key named by the form, even without script. [Concurrent first visits](631-first-tabs.md) need distinct cookie names.

Decided by the lead and builders for #631 part 2, 31 Dec 2026.
