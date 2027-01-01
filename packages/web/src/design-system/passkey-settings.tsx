import type { Secret } from "@politburo/core";
import type { JSX } from "hono/jsx/jsx-runtime";

export type PasskeySettingsProps = {
  readonly csrf: Secret<string>;
  readonly person: string;
  readonly keys: readonly { readonly id: string; readonly name: string }[];
};

export function PasskeySettings({ model }: { readonly model: PasskeySettingsProps }): JSX.Element {
  return (
    <div class="passkeys" data-controller="passkeys">
      <a href="/workspaces">← Inbox</a>
      <h1>Manage passkeys</h1>
      <p>Use a passkey to sign in without opening a link from the CLI.</p>
      <p>
        Signed in as <strong>{model.person}</strong>
      </p>
      <section aria-labelledby="saved-keys">
        <h2 id="saved-keys">Your passkeys</h2>
        <p id="not-removed" role="alert">
          Couldn’t remove that passkey. Check the list and try again.
        </p>
        {model.keys.length === 0 ? (
          <p>No passkeys yet.</p>
        ) : (
          <ul>
            {model.keys.map(({ id, name }) => (
              <li>
                <details>
                  <summary>
                    <strong>{name}</strong>
                    <span>Remove</span>
                  </summary>
                  <p>This removes the passkey from Politburo. You can still sign in with a CLI link.</p>
                  <form method="post" action="/passkeys/remove" autocomplete="off">
                    <input type="hidden" name="csrf" value={model.csrf.reveal()} />
                    <input type="hidden" name="id" value={id} />
                    <button type="submit">Confirm removal</button>
                  </form>
                </details>
              </li>
            ))}
          </ul>
        )}
        <p class="key-note">
          Renewing your token ends your sessions and passkeys. Use <code>politburo web</code> to sign in again and add
          new passkeys.
        </p>
      </section>
      <section aria-labelledby="add-key">
        <h2 id="add-key">Add a passkey</h2>
        <p data-passkeys-target="fallback">Adding a passkey needs JavaScript and a browser that supports passkeys.</p>
        <form
          hidden
          method="post"
          action="/passkeys/register"
          data-passkeys-target="form"
          data-action="submit->passkeys#add"
          autocomplete="off"
        >
          <input type="hidden" name="csrf" value={model.csrf.reveal()} />
          <label for="passkey-name">Passkey name</label>
          <input id="passkey-name" name="name" required maxlength={64} placeholder="Work laptop" />
          <button type="submit">Add passkey</button>
          <p role="status" aria-live="polite" data-passkeys-target="status"></p>
        </form>
      </section>
    </div>
  );
}
