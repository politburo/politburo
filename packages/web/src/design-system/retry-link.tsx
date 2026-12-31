import type { JSX } from "hono/jsx/jsx-runtime";

export function RetryLink(): JSX.Element {
  return (
    <a href="/workspaces?retry=1" data-turbo="false">
      Retry
    </a>
  );
}
