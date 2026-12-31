# What binds Continue to the browser? (#631)

Give the browser a random five-minute key in a Secure, HttpOnly, host-only SameSite=Lax cookie with no sign-in powers. Bind the form to its own link with HMAC-SHA-256 under that key, reusing the key across tabs. Check the single proof and cookie before redemption, including without script.

Decided by the lead and builders for #631 part 2, 31 Dec 2026.
