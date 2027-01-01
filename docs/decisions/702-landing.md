# What does a signed-out visitor see? (#702)

Show the same example team and CLI instructions at the root, at a bare `/sign-in` and when `/workspaces` has no valid session. Keep the 401 on the protected workspace URL. A missing session cookie needs no directory lookup. A current session at the root gets a private redirect to `/workspaces`. Use the existing viewer check so a stale session cannot trigger that redirect.

Reserve the warning for an unusable link. Give the same recovery instructions for a malformed, unknown, used or expired link and never echo its value. A well-formed link still waits for Continue before consumption. On narrow screens bring recovery above the introduction. The command and the team example work without script, with the role, lab and location in words in the picture and its accessible name.

Keep the example independent of the deployment. The footer uses the same external link component as other pages. Only those three fixed project addresses are allowed through the recording check. The browser records blank forms and local examples with no live requests.
