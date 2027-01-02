import { Secret } from "@politburo/core";
import type { TreeSend } from "../design-system/workspace-tree.tsx";
import { type TreeQuery, withMePath } from "../workspace-tree/query.ts";

export const sendStates = [
  "write",
  "numbered",
  "closed",
  "pending",
  "retry",
  "sent",
  "waiting",
  "refused",
  "reference",
  "vacant",
  "inform",
  "earlier",
] as const;
export function sampleSend(query: TreeQuery, example: string | undefined): TreeSend | undefined {
  if (!example || !query.scope?.position || query.before || !sendStates.some((value) => value === example)) return;
  const latest = withMePath("shop", query.scope);
  const numbered = example === "numbered";
  const position = `${latest}&address=position`;
  const state =
    example === "waiting"
      ? "sent"
      : example === "sent" ||
          example === "pending" ||
          example === "retry" ||
          example === "refused" ||
          example === "reference"
        ? example
        : "write";
  const notice = {
    write: "",
    sent: example === "waiting" ? "Message waiting for reopening." : "Message sent.",
    refused: "The recipient changed. Choose again before sending.",
    reference: "Enter a valid reference or leave it blank.",
    pending: "Check the result before trying again.",
    retry: "No answer recorded yet. Retry only this exact message.",
  }[state];
  return {
    latest,
    ...(example === "earlier" ? { recovery: { prefix: "sample", check: new Secret("") } } : {}),
    alternate: numbered ? latest : example === "inform" ? undefined : position,
    unconfirmed: false,
    direct: example !== "inform",
    form:
      example === "vacant"
        ? undefined
        : {
            state,
            notice,
            action: numbered ? position : latest,
            id: "example",
            command: "",
            csrf: new Secret(""),
            previous: "",
            draft: `sample-${example}`,
            body: state === "sent" || state === "write" ? "" : "Please check the new cover.",
            reference: state === "reference" ? "cover draft" : "",
            kind: "inform",
            label: numbered ? "position" : example === "earlier" ? "session 2" : "session 1",
            fresh: false,
            readOnly: state === "sent" || state === "refused",
          },
  };
}
