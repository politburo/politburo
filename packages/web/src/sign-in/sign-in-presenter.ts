import type { Secret } from "@politburo/core";

export type SignIn =
  | { readonly kind: "continue"; readonly token: Secret<string>; readonly csrf: Secret<string> }
  | {
      readonly kind: "signed-in";
      readonly person: string;
      readonly workspaces: readonly string[];
      readonly unconfirmed: readonly string[];
      readonly retry: boolean;
    };

export function presentSignIn(state: SignIn): { readonly title: string; readonly detail: string } {
  if (state.kind === "continue")
    return {
      title: "Sign in to Politburo",
      detail: "Continue only if you opened this link yourself. This replaces the current sign-in and clears drafts.",
    };
  return { title: "Your workspaces", detail: `Signed in as ${state.person}` };
}
