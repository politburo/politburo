import { type Secret, visibleLine } from "@politburo/core";
import type { PasskeySettingsProps } from "../design-system/passkey-settings.tsx";

export type Passkeys = {
  readonly csrf: Secret<string>;
  readonly person: string;
  readonly keys: readonly { readonly id: string; readonly name: string }[];
};

export function presentPasskeys(state: Passkeys): PasskeySettingsProps {
  return {
    csrf: state.csrf,
    person: visibleLine(state.person),
    keys: state.keys.map(({ id, name }) => ({ id, name: visibleLine(name) || "Unnamed passkey" })),
  };
}
