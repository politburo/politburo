/** What the page anyone may see says: the way in, and where to read more. */
export type Welcome = {
  readonly title: string;
  readonly lead: string;
  readonly command: string;
  readonly after: string;
  readonly more: { readonly href: string; readonly text: string };
};

/**
 * The wording of the page anyone may see. It names no workspace and no
 * person, since whoever asks has shown nothing yet: a person signs in from
 * the CLI, which opens a link of its own.
 */
export function presentWelcome(): Welcome {
  return {
    title: "Politburo",
    lead: "Mail and topology for teams of agents and the people who direct them.",
    command: "politburo web",
    after:
      "Signing in from the web view is still to come. Once it is here, run this where you use Politburo and it opens the web view for you.",
    more: { href: "https://github.com/politburo/politburo", text: "Read how Politburo works" },
  };
}
