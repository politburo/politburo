import { isDeepStrictEqual } from "node:util";
import {
  type ExportedTopology,
  exportedTopologyAnswer,
  type GroupDocument,
  normaliseTopology,
  REQUEST_BODY_MAX_BYTES,
} from "@politburo/core";
import { type Options, parseOptionsAndOne } from "../arguments/arguments.ts";
import { callRetrying } from "../client/client.ts";
import type { ExitCode } from "../exit-code/exit-code.ts";
import { failCall, failUsage } from "../failure/failure.ts";
import type { PrintingIo } from "../io/io.ts";
import { printAnswer } from "../output/output.ts";
import { contentCommandId, TOPOLOGY_FILE_MAX_BYTES } from "./apply.ts";
import { openOwner, topologyFrom } from "./owner.ts";

const OPTIONS = { url: { type: "string" }, workspace: { type: "string" }, topology: { type: "string" } } as const;
export const EXPORT_OPTIONS: Options = OPTIONS;

function teamsOf(doc: GroupDocument, parent?: string): object {
  return Object.fromEntries(
    doc.teams
      .filter((t) => t.parent === parent)
      .map(({ path }) => {
        const children = teamsOf(doc, path);
        const limits = doc.teamLimits?.find((t) => t.team === path)?.limits;
        const entries = new Map<string, object>();
        const positions = doc.positions.filter((p) => p.team === path);
        for (const { key, name, role } of positions) {
          if (entries.has(name)) continue;
          entries.set(
            name,
            key === `${path}/${name}` ? { role } : { role, count: positions.filter((p) => p.name === name).length },
          );
        }
        for (const group of doc.groups ?? [])
          if (group.team === path) entries.set(group.name, { role: group.role, up_to: group.up_to });
        return [
          path.slice(path.lastIndexOf("/") + 1),
          {
            ...(limits ? { limits } : {}),
            ...Object.fromEntries(entries),
            ...(Object.keys(children).length ? { teams: children } : {}),
          },
        ];
      }),
  );
}

function recover(doc: GroupDocument): object | undefined {
  // Check the hierarchy before descending into a server-supplied document.
  if (new Set(doc.teams.map(({ path }) => path)).size !== doc.teams.length) return undefined;
  for (const { path, parent } of doc.teams) {
    const slash = path.lastIndexOf("/");
    if (parent !== (slash < 0 ? undefined : path.slice(0, slash))) return undefined;
  }
  const teams = teamsOf(doc);
  // A default role can also have been declared explicitly or overridden.
  // Drop it only when normalization recovers the entire document.
  for (const omit of [["lead", "worker"], ["lead"], ["worker"], []]) {
    const roles = Object.fromEntries(
      doc.roles.filter((r) => !omit.includes(r.name)).map(({ name, grants }) => [name, { grants }]),
    );
    const file = { topology: doc.topology, ...(doc.limits ? { limits: doc.limits } : {}), roles, teams };
    const normalized = normaliseTopology(file);
    if (normalized.ok && isDeepStrictEqual(normalized.value, doc)) return file;
  }
  return undefined;
}

type Output = { readonly text: string } | { readonly error: string };
const advice = "Recover the original file from version control or a backup before making changes. Nothing was changed.";
export async function topologyFile(
  { version, document }: ExportedTopology,
  maxBytes: number = TOPOLOGY_FILE_MAX_BYTES,
): Promise<Output> {
  const file = recover(document);
  if (!file)
    return { error: `This CLI cannot reproduce the entire applied version. Try a matching CLI version. ${advice}` };
  // Plan sends only topology and document. Apply adds the version, a fixed-width
  // hash and the command id. If that larger request fits, so does plan.
  const request = { topology: document.topology, baseVersion: version, document: file, planHash: "0".repeat(64) };
  const error = `The complete export would exceed the file or request size limit. ${advice}`;
  if (Buffer.byteLength(JSON.stringify({ ...request, commandId: contentCommandId(request) })) > REQUEST_BODY_MAX_BYTES)
    return { error };
  const header = `# Applied version ${version}. Original comments, anchors, layout and order are unavailable.
# Run politburo plan topology.yaml first. Check the changes. If the version differs, export again.
# Apply ignores these comments. Copy the version and supply the plan hash explicitly.
# politburo apply topology.yaml --base-version ${version} --plan-hash <hash>
`;
  const { stringify } = await import("yaml");
  const yaml = header + stringify(file, { lineWidth: 0 });
  if (Buffer.byteLength(yaml) <= maxBytes) return { text: yaml };
  const compact = `${header}# Compact JSON in YAML because the expanded file exceeds the size limit.\n${JSON.stringify(file)}\n`;
  return Buffer.byteLength(compact) <= maxBytes ? { text: compact } : { error };
}

export async function topology(io: PrintingIo, args: readonly string[]): Promise<ExitCode> {
  const options = parseOptionsAndOne({ args, options: OPTIONS, what: "export" });
  const usage = (message: string) => failUsage(io, { json: false, message });
  if (!options.ok || options.value.argument !== "export")
    return usage("Use politburo topology export [--topology <name>].");
  const { values } = options.value;
  const name = topologyFrom(io, values.topology);
  if (!name.ok) return usage(name.error.message);
  const owner = await openOwner(io, values);
  if (!owner.ok) return usage(owner.error.message);
  const result = await callRetrying(
    {
      server: owner.value.server,
      operation: "export_topology",
      body: { topology: name.value },
      credential: owner.value.credential,
      answer: exportedTopologyAnswer,
    },
    io.sleep,
  );
  if (result.kind !== "ok")
    return failCall(io, {
      json: false,
      caller: "person",
      failure: result,
      sentences: {
        route_unknown: "Check the server address. An older server may not support topology export.",
        caller_not_allowed: "Check the topology name and use an owner or admin credential for that topology.",
      },
    });
  if (result.value.document.topology !== name.value)
    return usage("The server returned a different topology. Check the server and workspace.");
  const file = await topologyFile(result.value);
  return "error" in file ? usage(file.error) : printAnswer(io, { json: false, text: file.text });
}
