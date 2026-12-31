import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";

export function SignInCard({ children }: { readonly children: Child }): JSX.Element {
  return (
    <section class="sign-in">
      <small>Politburo</small>
      {children}
    </section>
  );
}
