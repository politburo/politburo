import { DurableObject } from "cloudflare:workers";
import {
  type AckProcessing,
  ackProcessing,
  addDuration,
  type BrowserSendRequest,
  type CallContext,
  type ChooseDelivery,
  type ConversationCursor,
  chooseDelivery,
  commandId,
  type DeliveryId,
  DUE_RETRY,
  type Host,
  holdsARoleHere,
  type Identity,
  type Instant,
  instant,
  noProviders,
  openWorkspace,
  type PersonalDelivery,
  type PersonalInbox,
  type PersonalInboxRead,
  previewWorkspaceRemoval,
  type ReplyOutcome,
  type ReplyRequest,
  readConversation,
  readPersonalDelivery,
  readPersonalInbox,
  readReplyOutcome,
  readSendOutcome,
  removeFromWorkspace,
  replyFromBrowser,
  runDue,
  Secret,
  type SendOutcome,
  type Served,
  type SqlValue,
  type StorageTransaction,
  sendFromBrowser,
  serveHttp,
  type TellPeople,
  topologyApplied,
  unavailableRunner,
  unreachable,
  type WorkspaceMaker,
  type WorkspaceRemoval,
  type WorkspaceTree,
  workspaceTree,
} from "@politburo/core";
import type { BrowserConversation, TreeScope } from "@politburo/web";
import {
  askDirectory,
  DeploymentIdentity,
  DirectoryUnavailable,
  routeOf,
} from "../deployment-identity/deployment-identity.ts";
import { DIRECTORY_NAME, type FirstApply, type NotedTopology } from "../directory-object/directory-object.ts";
import { DurableObjectStorageAdapter } from "../durable-object-storage/durable-object-storage.ts";
import { holdLimit } from "../hold-limit/hold-limit.ts";
import {
  claimRefused,
  faultResponse,
  logFault,
  logNotice,
  routeUnknown,
  unavailableResponse,
} from "../host-answer/host-answer.ts";
import { ObjectWake } from "../object-wake/object-wake.ts";
import { OwnerIdentity } from "../owner-identity/owner-identity.ts";
import { PAGE_TAG, PageSockets } from "../page-sockets/page-sockets.ts";
import { logPassedOver } from "../passed-over/passed-over.ts";
import { collectionLeft, heldRequestOf, holdReceive, SocketHolds } from "../receive-hold/receive-hold.ts";
import { readBody } from "../request-body/request-body.ts";
import { waitSpent } from "../wait-spent/wait-spent.ts";
import { tellPeopleFor } from "../webhook-tell-people/webhook-tell-people.ts";
import { type WorkspaceId, workspaceId } from "../workspace-id/workspace-id.ts";
import { WorkspaceSecrets } from "../workspace-secrets/workspace-secrets.ts";
import { markMembership, reconcileMembership, sendMembership } from "./membership-producer.ts";

// A workspace where no topology was applied: a removal neither closes it nor takes anything over there.
const NOTHING_MOVES: WorkspaceRemoval = { kind: "takes_over", takeOvers: [] };

/**
 * One workspace: one Durable Object, named by the workspace, holding its
 * event log and query models in the object's built-in SQLite.
 *
 * It keeps nothing of the workspace in memory. A receive it holds is a
 * hibernatable WebSocket the platform keeps, tagged with its position, so the
 * object may sleep while one is open (#472). The platform may
 * evict or restart the object between any two calls, and a new instance
 * reads only what was committed. `storage` and `holds` are fields, not methods, so they
 * are not callable over RPC; the Worker reaches the object by `fetch`.
 */
export class WorkspaceObject extends DurableObject {
  readonly storage: DurableObjectStorageAdapter;
  readonly #pages: PageSockets;
  get pageHints(): Host["pageHints"] {
    return this.#pages;
  }

  /** The receives held now, as the platform's sockets, and the object's notify. */
  readonly holds: SocketHolds;
  readonly #wake: ObjectWake;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    const directory = () => env.DIRECTORY?.getByName(DIRECTORY_NAME);
    this.#pages = new PageSockets(ctx, {
      start: async (request) => directory()?.startPage(request),
      current: async (id) => directory()?.currentPage(id),
      admits: (person) => this.admitsViewer(person),
    });
    this.holds = new SocketHolds(ctx, () => Date.now());
    this.storage = new DurableObjectStorageAdapter(
      ctx.storage,
      env.DIRECTORY === undefined
        ? undefined
        : (tx, native, events) => markMembership(tx, native, this.#namedWorkspace(), events),
    );
    this.#wake = new ObjectWake(ctx.storage);
  }

  /**
   * Answers one request to this workspace, passed by the Worker's `fetch` with the
   * request's path starting at `/v1`. The workspace is the name this object
   * was got by, which the platform gives it, so no caller can name another.
   * Opens the workspace, which changes nothing once it is up to date, and
   * passes the request to the core's `serveHttp` with a host made for this
   * request and a fresh call context for each ask: the platform's clock, and
   * a random UUID for each new id.
   *
   * A workspace comes into being only at a request from the owner: at their
   * apply where the deployment has a directory, and at any of their requests
   * where it has none, as the paragraph on the directory below says. Any
   * other request to a workspace never opened is 404 `route_unknown` and
   * writes nothing, so a caller with no credential cannot make the deployment
   * keep a database for every name it sends. That check comes before
   * anything else, the hold included.
   *
   * A receive that asked to wait and found nothing, and that the Worker
   * marked as one it may hold (`HOLD_HEADER`), is held over a hibernatable
   * WebSocket, by `holdReceive` (#472): the object accepts its
   * end, tagged with the position, serves the receive again in the same
   * request and, still empty, answers 101 with the Worker's end and has
   * nothing more to do. A notice for the position sends one word on the
   * socket, and the Worker asks again, as the hold did in memory before. The
   * Worker reaches the object by `fetch`, not RPC, because the platform
   * carries the caller's going away to the request's `signal` over `fetch`,
   * and a socket is passed only as a `fetch`'s answer. When the Worker asks
   * again after a cut-off, it says how much of the wait has gone already
   * (`WAIT_SPENT_HEADER`), and the hold takes only what is left. The body is
   * read once, and each ask is served a request built afresh from its bytes.
   *
   * A throw is a fault. It is logged here, where it was met, and answered
   * 500 with a fixed body, so no detail of it leaves the object. The one
   * throw that is no fault of the call is the directory's not answering a
   * person's request, after it was asked once more where the platform
   * allows: logged as a notice, as the Worker logs a reset of this object,
   * it is answered 503 `host_unavailable`, so the person asks again.
   *
   * Where the deployment has a directory, a workspace is there once a
   * topology was applied in it, read from its own storage without writing
   * and without the directory (#420 part 3c): before that, every request but
   * an apply is answered 404 `route_unknown`, the owner's other routes
   * included, and makes no table, so no caller learns of a workspace that
   * holds nothing. An apply there is the owner's, or a person's whose claim
   * of the name the directory took (#470 part 5); a person's apply asks the
   * directory for the claim first, and one it refuses makes no table.
   * Where it has none, a workspace never opened is opened by the owner's
   * first request of any route, as before there was a directory.
   *
   * Identity notes the workspace in the directory before the core is
   * called, on the routes through which a person comes to hold a role
   * (#420 part 3b), and only once it knows the caller. This object marks the
   * workspace opened after an apply answered 200, the fact a stranger will
   * be answered by, since only such an apply says a topology is there. The
   * mark follows the directory's rules for a reset, but takes back no answer
   * the core gave: one the directory cannot write now is logged as a notice,
   * and any other error as a fault. The next apply, bind or unbind writes it
   * all the same, since its note says a topology is applied here, which is
   * how a workspace applied to before the mark existed comes to read as
   * opened.
   */
  override async fetch(given: Request): Promise<Response> {
    // Object-only upgrade. The Worker exposes no route to this path.
    if (new URL(given.url).pathname === "/private/page-socket") return this.#pages.subscribe(given, this.env);
    // Kept outside the try, so a directory that fails once the name is
    // claimed still has the claim released where nothing was applied.
    let claimed: { readonly workspace: WorkspaceId; readonly claimId: string } | undefined;
    try {
      const { request, mayHold } = heldRequestOf(given);
      const workspace = this.#workspace();
      // Read first, so a bad value from the Worker faults before any work.
      const spent = waitSpent(request.headers);
      const route = routeOf(request);
      const found = await this.#topology(request, route);
      if (found === "unknown_here") return routeUnknown();
      const claim = found === "claim" ? await this.#claim(request, workspace) : undefined;
      if (claim instanceof Response) return claim;
      if (claim?.kind === "claimed") claimed = { workspace, claimId: claim.claimId };
      const topology = found === "claim" ? "none" : found;
      const host = this.#hostFor(workspace, topology);
      await this.#openWorkspace(callContext().now);
      const receiveBudget = { remaining: collectionLeft(request.headers) };
      const response = await holdReceive({
        receiveBudget,
        ask: await askFor(request, host, receiveBudget),
        holds: this.holds,
        limit: () => holdLimit(this.env.RECEIVE_HOLD_LIMIT_MS),
        spent,
        now: () => Date.now(),
        mayHold,
        signal: request.signal,
      });
      if (route === "apply_topology" && found === "applied" && (await this.#answeredUnknown(response))) {
        const makes = await this.#deploymentIdentity(workspace, "applied").makesWorkspaces(request);
        if (makes === "yes") return claimRefused("name_taken");
      }
      if (route === "apply_topology" && response.status === 200) {
        await this.#markOpened(workspace, firstApplyOf(found, claim));
        if (claim !== undefined) await this.#closeIfRemoved(workspace, claim);
      } else if (claim?.kind === "claimed") {
        await this.#releaseClaim(workspace, claim.claimId);
      }
      return response;
    } catch (error) {
      // Logged before storage is read, so a read that fails too leaves this
      // error, the cause, in the log.
      const unavailable = error instanceof DirectoryUnavailable;
      if (unavailable) {
        logNotice({
          where: "the workspace object",
          what: "the deployment's directory could not answer a person's request",
          error,
          ending: "points_to_readme",
        });
      } else {
        logFault("the workspace object", error);
      }
      // A claim whose topology landed stays: the name is the person's now.
      if (claimed !== undefined && !(await topologyApplied(this.storage))) {
        await this.#releaseClaim(claimed.workspace, claimed.claimId);
      }
      return unavailable ? unavailableResponse() : faultResponse();
    }
  }

  /**
   * A held socket closed from the Worker's side: its hold ended, by the
   * notice, the time or its caller going away. The object closes its own end
   * too, so the socket holds no place under the caps from now on.
   */
  override webSocketClose(socket: WebSocket): void {
    // A peer close puts a hibernatable socket in CLOSING before this
    // callback. It still needs our close frame to finish the handshake.
    // At teardown a peer may already be detached. Its tags are no longer
    // available, and both kinds of socket need the same close frame.
    socket.close(1000);
  }

  /** A page only listens. It cannot issue a command on the socket. */
  override webSocketMessage(socket: WebSocket): void {
    if (this.ctx.getTags(socket).includes(PAGE_TAG)) socket.close(1008);
  }

  /** A held socket broken, as a close the Worker never sent: it holds no place from now on, as at a close. */
  override webSocketError(socket: WebSocket): void {
    if (socket.readyState === WebSocket.OPEN) socket.close(1011, "the hold's socket broke");
  }

  /** Browser RPC for a directory-verified person. The core authorizes each topology. */
  async treeFor(
    person: string,
    scope?: TreeScope,
    before?: ConversationCursor,
  ): Promise<(WorkspaceTree & { conversation?: BrowserConversation; numbered?: WorkspaceTree["target"] }) | undefined> {
    if (!(await topologyApplied(this.storage))) return undefined;
    const { now } = callContext();
    await this.#openWorkspace(now);
    // The first read can check whether to offer a separate position link.
    // Never use that address as the default, even for a vacant position.
    const latest =
      scope?.topology && scope.position && !before ? { topology: scope.topology, position: scope.position } : undefined;
    const first = await workspaceTree(this, {
      person,
      now,
      ...(latest
        ? { selection: { topology: latest.topology, to: { kind: "position", position: latest.position } } }
        : {}),
    });
    if (!first || !scope) return first;
    const { target: numbered, ...tree } = first;
    const topology = tree.topologies.find((t) => t.name === scope.topology);
    if (
      (scope.topology && !topology) ||
      (scope.team && !topology?.teams.some((t) => t.path === scope.team?.path)) ||
      (scope.position && !topology?.positions.some((p) => p.id === scope.position))
    )
      return tree;
    const thread = await readConversation(this, {
      ...scope,
      ...(before ? { before } : {}),
      workspace: this.#workspace(),
      caller: { kind: "person", id: person },
    });
    if (!thread.ok) return undefined;
    const result = { ...tree, conversation: thread.value };
    const row = topology?.positions.find((entry) => entry.id === scope.position);
    if (!topology || !row || before || row.state === "retired") return result;
    // Check each offered address independently. The send checks the exact
    // selection again, even if a replacement overtakes this page.
    const target =
      row.generation === undefined
        ? undefined
        : (
            await workspaceTree(this, {
              person,
              now,
              selection: {
                topology: topology.name,
                to: { kind: "session", position: row.id, generation: row.generation },
              },
            })
          )?.target;
    return { ...result, ...(target ? { target } : {}), ...(numbered ? { numbered } : {}) };
  }

  /** Private browser RPC. The directory supplies the person after checking the session. */
  async inboxFor(
    request: Omit<PersonalInboxRead, "workspace" | "now"> & {
      readonly delivery?: DeliveryId;
      readonly history?: ConversationCursor;
      readonly everything?: true;
    },
  ): Promise<
    (PersonalInbox & { readonly selection?: PersonalDelivery; readonly conversation?: BrowserConversation }) | undefined
  > {
    if (!(await topologyApplied(this.storage))) return undefined;
    const { now } = callContext();
    await this.#openWorkspace(now);
    const workspace = this.#workspace();
    const { delivery, history, everything, ...read } = request;
    const answer = await readPersonalInbox(this, { ...read, workspace, now });
    if (!answer.ok) return undefined;
    if (!delivery) return answer.value;
    // Keep a lookup outside the displayed slice under the same RPC deadline.
    const selected = await readPersonalDelivery(this, { workspace, caller: read.caller, delivery });
    if (!selected.ok) {
      if (!(await this.storage.transaction((tx) => holdsARoleHere(tx, read.caller.id)))) return undefined;
      return answer.value;
    }
    // The list filter and its cursor do not narrow the selected exchange.
    // Its scope comes from the authorised copy, never a submitted topology.
    const { entry } = selected.value;
    const position =
      entry.state === "returned"
        ? entry.recipient
        : entry.sender.kind === "position"
          ? entry.sender.position
          : undefined;
    const thread = await readConversation(this, {
      workspace,
      caller: read.caller,
      topology: entry.topology,
      ...(position && !everything ? { position } : {}),
      ...(history ? { before: history } : {}),
    });
    if (!thread.ok) {
      if (!(await this.storage.transaction((tx) => holdsARoleHere(tx, read.caller.id)))) return undefined;
      return answer.value;
    }
    return { ...answer.value, selection: selected.value, conversation: thread.value };
  }

  /** Private RPC. The directory supplies the verified caller and the workspace reviewed with this draft. */
  async sendOutcomeFor(request: {
    readonly workspace: string;
    readonly caller: PersonalInboxRead["caller"];
    readonly input: BrowserSendRequest;
  }): Promise<SendOutcome | undefined> {
    if (request.workspace !== this.#workspace() || !(await topologyApplied(this.storage))) return undefined;
    await this.#openWorkspace(callContext().now);
    return readSendOutcome(this, request);
  }

  async sendTreeMessage(request: {
    readonly workspace: string;
    readonly caller: PersonalInboxRead["caller"];
    readonly input: BrowserSendRequest;
  }): Promise<"sent" | "waiting" | "unconfirmed"> {
    if (request.workspace !== this.#workspace() || !(await topologyApplied(this.storage))) return "unconfirmed";
    const context = callContext();
    await this.#openWorkspace(context.now);
    const answer = await sendFromBrowser(
      { storage: this.storage, wake: this.#wake, notify: this.holds, pageHints: this.pageHints },
      { ...request, context },
    );
    // A retry denied after role loss cannot tell the browser its earlier send failed.
    return !answer.ok ? "unconfirmed" : answer.value.closedAt === undefined ? "sent" : "waiting";
  }

  async replyOutcomeFor(request: {
    readonly workspace: string;
    readonly caller: PersonalInboxRead["caller"];
    readonly input: ReplyRequest;
  }): Promise<ReplyOutcome | undefined> {
    if (request.workspace !== this.#workspace() || !(await topologyApplied(this.storage))) return undefined;
    await this.#openWorkspace(callContext().now);
    return readReplyOutcome(this, request);
  }

  async sendReply(request: {
    readonly workspace: string;
    readonly caller: PersonalInboxRead["caller"];
    readonly input: ReplyRequest;
  }): Promise<"sent" | "waiting" | "unconfirmed"> {
    if (request.workspace !== this.#workspace() || !(await topologyApplied(this.storage))) return "unconfirmed";
    const context = callContext();
    await this.#openWorkspace(context.now);
    const answer = await replyFromBrowser(
      { storage: this.storage, wake: this.#wake, notify: this.holds, pageHints: this.pageHints },
      { ...request, context },
    );
    // A retry denied after role loss cannot tell the browser its earlier send failed.
    return !answer.ok ? "unconfirmed" : answer.value.closedAt === undefined ? "sent" : "waiting";
  }

  async chooseMail(command: ChooseDelivery): Promise<boolean> {
    if (!(await topologyApplied(this.storage))) return false;
    const context = callContext();
    await this.#openWorkspace(context.now);
    return (await chooseDelivery(this, { command, context })).ok;
  }

  async finishMail(command: AckProcessing): Promise<boolean> {
    if (!(await topologyApplied(this.storage))) return false;
    const context = callContext();
    await this.#openWorkspace(context.now);
    const result = await ackProcessing(this, { command, context });
    return result.ok || result.error.code === "delivery_processing_already_acked";
  }

  /** Private directory probe. The normal open schedules the report. */
  async prepareMembership(): Promise<"absent" | "pending"> {
    if (!(await topologyApplied(this.storage))) return "absent";
    await this.#openWorkspace(callContext().now);
    return "pending";
  }

  /** A directory hint alone proves neither that the workspace exists nor that the viewer belongs. */
  async admitsViewer(person: string): Promise<boolean> {
    if (!(await topologyApplied(this.storage))) return false;
    await this.#openWorkspace(callContext().now);
    return this.storage.transaction((tx) => holdsARoleHere(tx, person));
  }

  /**
   * What this workspace costs the deployment, as `person list` shows it for
   * a workspace someone other than the owner made (#462 part 2): how many
   * positions it has heard from, one row of `last_heard` each, and how many
   * events its log took in the day before `now`. A workspace never opened
   * holds neither table, and reads as none of either. It writes nothing and
   * opens nothing, so asking costs the workspace no schema.
   */
  async usage(now: number): Promise<WorkspaceUsage> {
    if (!Number.isSafeInteger(now)) throw new Error("A workspace's usage is read only at a time in milliseconds");
    if (!(await this.#opened())) return { positionsHeard: 0, writtenInDay: 0 };
    return this.storage.transaction(async (tx) => {
      const tables = await tx.query(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('events', 'last_heard')",
        [],
      );
      const has = (name: string): boolean => tables.some((row) => row.name === name);
      const positionsHeard = has("last_heard") ? await countOf(tx, "SELECT count(*) AS n FROM last_heard", []) : 0;
      const writtenInDay = has("events")
        ? await countOf(tx, "SELECT count(*) AS n FROM events WHERE recorded_at > ?", [now - USAGE_DAY])
        : 0;
      return { positionsHeard, writtenInDay };
    });
  }

  /**
   * What removing `removing` would do in this workspace (#470 part 3), judged
   * and not done: closing it, where they made it, as `maker` says, and no
   * topology here would keep an owner who can sign in, with how many
   * positions have a session heard from in the last day; or else the
   * topologies whose bindings the removal would give the deployment's owner
   * (#462 part 4). A workspace where no topology was applied is neither
   * closed nor taken over, and is asked nothing. It writes nothing. Throws
   * {@link DirectoryUnavailable} while the directory cannot answer.
   */
  async previewRemoval(given: {
    readonly removing: string;
    readonly maker: WorkspaceMaker;
  }): Promise<WorkspaceRemoval> {
    if (!(await topologyApplied(this.storage))) return NOTHING_MOVES;
    return previewWorkspaceRemoval(this.#hostFor(this.#workspace(), "applied"), {
      to: this.#deploymentOwner(),
      ...given,
      context: callContext(),
    });
  }

  /**
   * Removes a person, already marked removed, from this workspace, and
   * answers what it did: closes it, as the control plane, where they made it
   * and no topology keeps an owner who can sign in, or else makes the
   * deployment's owner an owner of each topology in which no owner can still
   * sign in. A removal calls it in each workspace the directory noted, with
   * its own command id as `run`: sent again under that id, it changes
   * nothing, and a new removal judges afresh. Throws
   * {@link DirectoryUnavailable} while the directory cannot answer, having
   * made only the takeovers judged before.
   */
  async remove(given: { readonly run: string; readonly maker: WorkspaceMaker }): Promise<WorkspaceRemoval> {
    const id = commandId(given.run);
    if (!id.ok) throw new Error(`A removal's command id did not parse: ${id.error.code}`);
    if (!(await topologyApplied(this.storage))) return NOTHING_MOVES;
    const context = callContext();
    const workspace = this.#workspace();
    await this.#openWorkspace(context.now);
    return removeFromWorkspace(this.#hostFor(workspace, "applied"), {
      to: this.#deploymentOwner(),
      run: id.value,
      workspace,
      maker: given.maker,
      context,
    });
  }

  // The person a takeover binds: the deployment's owner, whose id is a
  // setting. A removal reaches a workspace only where the deployment has a
  // directory and its owner set up, so an absent id here is a fault.
  #deploymentOwner(): string {
    const { OWNER_PERSON_ID } = this.env;
    if (OWNER_PERSON_ID === undefined) throw new Error("A takeover needs OWNER_PERSON_ID, the deployment owner's id");
    return OWNER_PERSON_ID;
  }

  /**
   * The platform's alarm, set by wake from the earliest time the core asked
   * for. Once that time is due it spends it and calls the core's `runDue`,
   * which does what has fallen due and asks wake for the next time (#297). It
   * tolerates firing late or more than once: with no time waiting it does
   * nothing, and before the time waiting, which the platform's own retry of a
   * failed alarm, or an alarm left from before, can meet, it sets the alarm
   * for that time again. Spending leaves a retry's time
   * waiting, a minute on, with its alarm, so a call cut off by a throw or by a
   * reset, which runs no `catch`, is called again; once `runDue` is done, the
   * earliest time asked for since replaces the retry, and with none nothing
   * is left waiting. A throw is logged as a fault and thrown again; a mark
   * whose work threw, which `runDue` passes over and gives it (#330), is
   * logged with its position and not thrown, since the marks after it ran.
   */
  override async alarm(): Promise<void> {
    try {
      const context = callContext();
      const retry = addDuration(context.now, DUE_RETRY);
      if ((await this.#wake.spend(context.now, retry)) !== "spent") return;
      if (await this.#opened()) {
        await this.#openWorkspace(context.now, true);
        const { DIRECTORY } = this.env;
        if (DIRECTORY)
          await sendMembership(this.storage, context.now, (report) =>
            DIRECTORY.get(DIRECTORY.idFromName(DIRECTORY_NAME)).receiveMembership(report),
          );
        await runDue(
          {
            storage: this.storage,
            wake: this.#wake,
            notify: this.holds,
            pageHints: this.pageHints,
            tellPeople: this.#tellPeople(this.#namedWorkspace()),
            providers: noProviders,
          },
          {
            context,
            passedOver: logPassedOver,
          },
        );
      }
      await this.#wake.settle();
    } catch (error) {
      logFault("the workspace object's alarm", error);
      throw error;
    }
  }

  async #openWorkspace(at: Instant, alarm = false): Promise<void> {
    await openWorkspace(this.storage, { at });
    if (!this.env.DIRECTORY) return;
    const workspace = this.#namedWorkspace();
    await reconcileMembership(this.storage, workspace, at, alarm);
  }

  // The workspace this object holds, by the name it was got by.
  #workspace(): WorkspaceId {
    const workspace = this.#namedWorkspace();
    if (workspace === undefined) throw new Error("A workspace object was got by no name in the id syntax");
    return workspace;
  }

  // The workspace by the name the object was got by, where it has one. An
  // alarm reads it this way, never throwing: the platform runs an alarm with
  // no stub, so the name may not be given there, and the alarm read none
  // before the webhook, which only puts it in its text. A throw here would
  // stop every kind of work due, not only a telling.
  #namedWorkspace(): WorkspaceId | undefined {
    const name = this.ctx.id.name;
    const id = name === undefined ? undefined : workspaceId(name);
    return id?.ok === true ? id.value : undefined;
  }

  // The deployment's way to tell a person, from its settings: its webhook
  // where one is set, and the core's silent default otherwise.
  #tellPeople(workspace: WorkspaceId | undefined): TellPeople {
    return tellPeopleFor({ address: secretOf(this.env.TELL_WEBHOOK_URL), workspace });
  }

  // What the request finds of the workspace, read without the directory and
  // without writing. Where the deployment has a directory, a workspace is
  // there once a topology was applied in it (#420 part 3c), and before that
  // only an apply reaches it: the owner's goes on, and anyone else's is a
  // claim of the name, which the directory judges (#470 part 5); every
  // other request is unknown here, the owner's on any other route included. Where it has none, a workspace
  // is there once its database holds a table, as before there was one, and
  // until then only the owner's request reaches it, on any route but a
  // close, an open or a look at what a close would stop, so a mistyped name
  // is not closed into being (#455).
  async #topology(request: Request, route: string | undefined): Promise<NotedTopology | "claim" | "unknown_here"> {
    if (this.env.DIRECTORY === undefined) {
      if (await this.#opened()) return "none";
      if (route === "close_workspace" || route === "open_workspace" || route === "workspace_positions") {
        return "unknown_here";
      }
      return (await this.#owner().identify(request)).kind === "person" ? "none" : "unknown_here";
    }
    if (await topologyApplied(this.storage)) return "applied";
    if (route !== "apply_topology") return "unknown_here";
    return (await this.#owner().identify(request)).kind === "person" ? "none" : "claim";
  }

  // Claims the name for a person's first apply where no topology is applied
  // (#470 part 5), under a new claim id at the platform's time. A request
  // with no person token the directory holds, and a person not allowed to
  // make a workspace, are answered as before, `route_unknown`, so the
  // answer says nothing of the name to anyone who could not make it; the
  // other refusals are answered here, before the core, with nothing
  // written. A directory that cannot answer throws, and the apply waits.
  async #claim(
    request: Request,
    workspace: WorkspaceId,
  ): Promise<Response | { readonly kind: "claimed" | "go_on"; readonly person: string; readonly claimId: string }> {
    const claimId = crypto.randomUUID();
    const answer = await this.#deploymentIdentity(workspace, "none").claim(request, {
      claimId,
      now: callContext().now,
    });
    switch (answer.kind) {
      case "nobody":
        return routeUnknown();
      case "refused":
        return answer.code === "not_allowed" ? routeUnknown() : claimRefused(answer.code);
      case "claimed":
      case "go_on":
        return { kind: answer.kind, person: answer.person, claimId };
      default:
        return unreachable(answer);
    }
  }

  // Whether the core answered `route_unknown`, read from a copy so the
  // answer itself is still whole to send.
  async #answeredUnknown(response: Response): Promise<boolean> {
    if (response.status !== 404) return false;
    return (await response.clone().text()).includes('"code":"route_unknown"');
  }

  // Releases a claim once the core answered its apply with anything but
  // 200, so a refused apply does not count against its maker for the ten
  // minutes a claim holds. One the directory cannot take now is logged,
  // and the claim lapses at its time all the same.
  async #releaseClaim(workspace: WorkspaceId, claimId: string): Promise<void> {
    const { DIRECTORY } = this.env;
    if (DIRECTORY === undefined) return;
    try {
      await askDirectory(
        {
          directory: () => DIRECTORY.get(DIRECTORY.idFromName(DIRECTORY_NAME)),
          askingAgain: (first) => this.#askingAgain(first),
        },
        (directory) => directory.releaseClaim({ name: workspace, claimId }),
      );
    } catch (error) {
      if (!(error instanceof DirectoryUnavailable)) {
        logFault("the workspace object's release of a claim, after an apply it was made for was refused", error);
        return;
      }
      logNotice({
        where: "the workspace object",
        what: "the deployment's directory could not release a claim of this workspace's name; it lapses ten minutes after it was made",
        error,
        ending: "plain",
      });
    }
  }

  // Closes the workspace a person's first apply opened where the person was
  // removed meanwhile (#470 part 5): a removal marks them removed before it
  // asks any workspace, and one that asked this workspace while the apply
  // was still deciding found no topology and moved nothing, so this check,
  // made after the opened mark, sees the removal wherever that removal could
  // not see the topology. It runs as a removal runs, under the claim's id,
  // so a later removal changes nothing more. One the directory cannot answer
  // now is logged, and the workspace stays as the apply left it.
  async #closeIfRemoved(
    workspace: WorkspaceId,
    claim: { readonly person: string; readonly claimId: string },
  ): Promise<void> {
    const { DIRECTORY } = this.env;
    if (DIRECTORY === undefined) return;
    try {
      const held = await askDirectory(
        {
          directory: () => DIRECTORY.get(DIRECTORY.idFromName(DIRECTORY_NAME)),
          askingAgain: (first) => this.#askingAgain(first),
        },
        (directory) => directory.person(claim.person),
      );
      if (held !== undefined && !held.removed) return;
      await this.remove({ run: claim.claimId, maker: "removed_person" });
    } catch (error) {
      if (!(error instanceof DirectoryUnavailable)) {
        logFault(
          "the workspace object's check, after a first apply answered 200, that its maker was not removed",
          error,
        );
        return;
      }
      logNotice({
        where: "the workspace object",
        what: `the deployment's directory could not say whether the person who made workspace ${workspace} was removed during its first apply; run person remove again for them if they were removed`,
        error,
        ending: "plain",
      });
    }
  }

  // Whether the workspace was ever opened: its database holds a table. The
  // platform's own tables, named `_cf_`, do not count.
  async #opened(): Promise<boolean> {
    const tables = await this.storage.transaction((tx) => tx.query(OWN_TABLES, []));
    return tables.length > 0;
  }

  // Marks the workspace opened in the directory, where the deployment has
  // one, once an apply there was answered 200, asking once more after a
  // reset as identity does. A mark it cannot write now is logged, a notice
  // when the directory could not answer and a fault otherwise, and the
  // core's answer stands: the next apply answered 200 writes it, and so does
  // the next note of an apply, bind or unbind, since it says a topology is
  // applied here.
  async #markOpened(workspace: WorkspaceId, first: FirstApply | undefined): Promise<void> {
    const { DIRECTORY } = this.env;
    if (DIRECTORY === undefined) return;
    try {
      await askDirectory(
        {
          directory: () => DIRECTORY.get(DIRECTORY.idFromName(DIRECTORY_NAME)),
          askingAgain: (first) => this.#askingAgain(first),
        },
        (directory) => directory.noteOpened(workspace, first),
      );
    } catch (error) {
      if (!(error instanceof DirectoryUnavailable)) {
        // Named apart from a call answered 500: this apply was answered 200.
        logFault("the workspace object's opened mark, after an apply answered 200", error);
        return;
      }
      logNotice({
        where: "the workspace object",
        what: "the deployment's directory could not mark this workspace opened; the next apply, bind or unbind marks it",
        error,
        ending: "plain",
      });
    }
  }

  // Told before the directory is asked once more, from identity or the mark.
  #askingAgain(first: unknown): void {
    logNotice({
      where: "the workspace object",
      what: "the deployment's directory was cut off during a person's request; asking it once more",
      error: first,
      ending: "plain",
    });
  }

  #owner(): OwnerIdentity {
    const { OWNER_TOKEN, OWNER_PERSON_ID } = this.env;
    return new OwnerIdentity({ token: secretOf(OWNER_TOKEN), personId: OWNER_PERSON_ID });
  }

  // The deployment's identity, with the one question it does not answer:
  // whether the request is the deployment owner's, by the owner token alone,
  // which only the routes that close and open a workspace (#455, part 2) and
  // the read of what a close would stop, `workspace_positions` (part 3), ask.
  // A person token #420 issued, even to the owner's person id, is not the
  // owner token, so it is no.
  #identityFor(deployment: DeploymentIdentity): Identity {
    return {
      identify: (request) => deployment.identify(request),
      ownsDeployment: async (request) => (await this.#owner().identify(request)).kind === "person",
      canSignIn: (person) => deployment.canSignIn(person),
    };
  }

  // Made for each request from the deployment's settings, which hold nothing
  // of the workspace: the same on every request, and lost with nothing when
  // the object is evicted.
  #hostFor(workspace: WorkspaceId, topology: NotedTopology): Host {
    return {
      storage: this.storage,
      wake: this.#wake,
      notify: this.holds,
      pageHints: this.pageHints,
      tellPeople: this.#tellPeople(workspace),
      identity: this.#identityFor(this.#deploymentIdentity(workspace, topology)),
      secrets: new WorkspaceSecrets({ workspace, deploymentSecret: secretOf(this.env.DEPLOYMENT_SECRET) }),
      runner: unavailableRunner,
      providers: noProviders,
    };
  }

  #deploymentIdentity(workspace: WorkspaceId, topology: NotedTopology): DeploymentIdentity {
    const { DEPLOYMENT_SECRET, DIRECTORY } = this.env;
    return new DeploymentIdentity({
      owner: this.#owner(),
      ownerPersonId: this.env.OWNER_PERSON_ID,
      deploymentSecret: secretOf(DEPLOYMENT_SECRET),
      directory: DIRECTORY === undefined ? undefined : () => DIRECTORY.get(DIRECTORY.idFromName(DIRECTORY_NAME)),
      askingAgain: (first) => this.#askingAgain(first),
      noteMissed: (error) =>
        logNotice({
          where: "the workspace object",
          what: "the deployment's directory could not note this workspace before an owner's apply; the next apply, bind or unbind notes it",
          error,
          ending: "plain",
        }),
      standingUnknown: (error) =>
        logNotice({
          where: "the workspace object",
          what: "the deployment's directory could not say whether this workspace's maker may raise the limits on sending; an owner's plan or apply that raises one waits, as an apply by an owner who holds no role in that topology waits as topology_start_unknown",
          error,
          ending: "plain",
        }),
      workspace,
      topology,
      now: callContext().now,
    });
  }
}

/** The positions a workspace heard from, and the events its log took in a day. */
export type WorkspaceUsage = { readonly positionsHeard: number; readonly writtenInDay: number };

// The day `usage` counts writes over, in milliseconds.
export const USAGE_DAY = 86_400_000;

async function countOf(tx: StorageTransaction, sql: string, params: readonly SqlValue[]): Promise<number> {
  const [row] = await tx.query(sql, params);
  const n = row?.n;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new Error("A count read from storage is not one");
  return n;
}

const OWN_TABLES =
  "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' LIMIT 1";

function secretOf(value: string | undefined): Secret<string> | undefined {
  return value === undefined ? undefined : new Secret(value);
}

// One ask of the request: served a request built afresh from the body's
// bytes, read once here and no further than the core would, with a new call
// context, so every ask reads the body whole and none reuses another's.
async function askFor(
  request: Request,
  host: Host,
  receiveBudget: { remaining: number },
): Promise<() => Promise<Served>> {
  const { url, method, headers } = request;
  const body = await readBody(request);
  return () =>
    serveHttp({
      request: new Request(url, { method, headers, body: body === null ? null : body.slice() }),
      host,
      context: { ...callContext(), receiveBudget },
    });
}

function callContext(): CallContext {
  const now = instant(Date.now());
  if (!now.ok) throw new Error(`The platform's clock gave no instant: ${now.error.code}`);
  return { now: now.value, newId: () => crypto.randomUUID() };
}

// Who made a first apply, which its opened mark carries (#470 part 5): the
// person whose claim it waited for, the deployment's owner where the
// workspace held no topology, and nobody to name where it held one.
function firstApplyOf(
  found: NotedTopology | "claim",
  claim: { readonly person: string } | undefined,
): FirstApply | undefined {
  if (claim !== undefined) return { by: "person", person: claim.person };
  return found === "none" ? { by: "owner" } : undefined;
}
