import type { Secret } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";

/** Use a full navigation so the browser handles the redirect and never caches a Turbo snapshot. */
export function ContinueForm({ token }: { readonly token: Secret<string> }): JSX.Element {
  return (
    <form action="/sign-in" method="post" data-turbo="false" autocomplete="off">
      <input type="hidden" name="token" value={token.reveal()} />
      <button type="submit">Continue</button>
    </form>
  );
}
