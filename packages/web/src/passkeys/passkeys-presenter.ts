import { type Secret, visibleLine } from "@politburo/core";

export type Passkeys = {
  readonly csrf: Secret<string>;
  readonly person: string;
  readonly keys: readonly { readonly id: string; readonly name: string }[];
};

export function presentPasskeys(state: Passkeys): Passkeys {
  return {
    csrf: state.csrf,
    person: visibleLine(state.person),
    keys: state.keys.map(({ id, name }) => ({ id, name: visibleLine(name) || "Unnamed passkey" })),
  };
}
