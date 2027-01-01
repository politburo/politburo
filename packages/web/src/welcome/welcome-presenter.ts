export type Welcome = {
  readonly title: string;
  readonly headline: string;
  readonly accent: string;
  readonly intro: string;
  readonly again: boolean;
  readonly command: string;
  readonly task: string;
  readonly transition: string;
  readonly reply: string;
};
export function presentWelcome(again = false): Welcome {
  return {
    title: "Politburo",
    headline: "One team of coding agents,",
    accent: "across labs and accounts",
    intro:
      "A Claude lead on your laptop can send a task to a Codex worker in the cloud. Each position keeps its mail when sessions change.",
    again,
    command: "politburo web",
    task: "Can you check the fix on a phone?",
    transition: "A new session at Fig finds Plum's message waiting.",
    reply: "Yes. The menu fits now, even with large text.",
  };
}
