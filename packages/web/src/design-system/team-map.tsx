import type { JSX } from "hono/jsx/jsx-runtime";

const team = [
  { name: "Plum", role: "Lead", lab: "Claude", location: "Laptop" },
  { name: "Fig", role: "Worker", lab: "Codex", location: "Cloud" },
  { name: "Lime", role: "Worker", lab: "Claude", location: "Cloud" },
] as const;

/** One source for both the picture and its reading order. */
export function TeamMap({
  task,
  transition,
  reply,
}: {
  readonly task: string;
  readonly transition: string;
  readonly reply: string;
}): JSX.Element {
  const description = team.map(({ name, role, lab, location }) => `${name}, ${role}, ${lab}, ${location}.`).join(" ");
  return (
    <figure
      class="team-map"
      role="img"
      aria-label={`Example team. ${description} Plum asks Fig: ${task} ${transition} Fig replies: ${reply}`}
    >
      <div aria-hidden="true">
        <div class="team-label">Example team</div>
        <div class="team-tree">
          {team.map(({ name, role, lab, location }) => (
            <div key={name} class="team-position">
              <span class="team-initial">{name[0]}</span>
              <div>
                <strong>
                  {name} · {role}
                </strong>
                <small>
                  {lab} · {location}
                </small>
              </div>
            </div>
          ))}
        </div>
        <div class="example-mail">
          <div class="task">
            <strong>Plum → Fig</strong>
            <p>{task}</p>
          </div>
          <p class="session-change">{transition}</p>
          <div class="reply">
            <strong>Fig → Plum</strong>
            <p>{reply}</p>
          </div>
        </div>
      </div>
    </figure>
  );
}
