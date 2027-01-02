import type { JSX } from "hono/jsx/jsx-runtime";
export function TeamMark(): JSX.Element {
  return (
    <svg class="team-mark" viewBox="0 0 36 36" aria-hidden="true">
      <path
        fill="var(--accent)"
        d="M9 2h18a8 8 0 0 1 8 8v12a8 8 0 0 1-8 8H16l-9 5v-5a8 8 0 0 1-6-8V10a8 8 0 0 1 8-8Z"
      />
      <path stroke="var(--on-accent)" stroke-width="2" fill="none" d="M18 10v6m-7 5v-5h14v5" />
      <g fill="var(--on-accent)">
        <circle cx="18" cy="10" r="3.2" />
        <circle cx="11" cy="22" r="3.2" />
        <circle cx="25" cy="22" r="3.2" />
      </g>
    </svg>
  );
}
