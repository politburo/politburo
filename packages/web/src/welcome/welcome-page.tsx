import type { JSX } from "hono/jsx/jsx-runtime";
import type { AssetPaths } from "../app/web-app.ts";
import { Document } from "../design-system/document.tsx";
import { Landing } from "../design-system/landing.tsx";
import { TeamMap } from "../design-system/team-map.tsx";
import type { Welcome } from "./welcome-presenter.ts";

export function WelcomePage({
  welcome,
  assets,
}: {
  readonly welcome: Welcome;
  readonly assets: AssetPaths;
}): JSX.Element {
  return (
    <Document passkeyEntry disableSnapshots title={welcome.title} assets={assets}>
      <Landing
        headline={welcome.headline}
        accent={welcome.accent}
        intro={welcome.intro}
        again={welcome.again}
        command={welcome.command}
      >
        <TeamMap task={welcome.task} transition={welcome.transition} reply={welcome.reply} />
      </Landing>
    </Document>
  );
}
