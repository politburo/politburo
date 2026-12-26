import { afterEach, describe, expect, it, vi } from "vitest";
import { logFault, logNotice } from "./host-answer.ts";

// A fault's line carries the detail of its `cause` too, since the platform's
// log keeps none (#330), and follows a chain of causes at most four deep, so a
// cause that names the error itself ends.

afterEach(() => vi.restoreAllMocks());

/** An error whose chain of causes, `chain` errors below it, ends in one with no cause. */
function chained(chain: number): Error {
  let error = new Error(`cause ${chain}`);
  for (let at = chain - 1; at >= 0; at -= 1) error = new Error(at === 0 ? "top" : `cause ${at}`, { cause: error });
  return error;
}

function depthOf(detail: unknown): number {
  let depth = 0;
  let at: unknown = detail;
  while (typeof at === "object" && at !== null && Object.hasOwn(at, "cause")) {
    at = Reflect.get(at, "cause");
    depth += 1;
  }
  return depth;
}

function logged(error: unknown): unknown {
  const faults = vi.spyOn(console, "error").mockImplementation(() => {});
  logFault("a test", error);
  return JSON.parse(String(faults.mock.calls[0]?.[1]));
}

describe("a fault's line", () => {
  it("carries its cause's name, message and stack", () => {
    const cause = new TypeError("the statement failed");
    expect(logged(new Error("wrapped", { cause }))).toMatchObject({
      message: "wrapped",
      cause: { name: "TypeError", message: "the statement failed", stack: cause.stack },
    });
  });

  it("carries only the type of a cause that is not an Error", () => {
    expect(logged(new Error("wrapped", { cause: "text" }))).toMatchObject({ cause: { thrown: "string" } });
  });

  it("follows a chain four causes deep whole", () => {
    expect(depthOf(logged(chained(4)))).toBe(4);
  });

  it("stops a chain at four causes", () => {
    expect(depthOf(logged(chained(5)))).toBe(4);
  });

  it("ends for a cause that names the error itself", () => {
    const error = new Error("its own cause");
    error.cause = error;
    expect(depthOf(logged(error))).toBe(4);
  });
});

describe("a notice's line", () => {
  it("carries its cause without a stack", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logNotice({
      where: "the Worker",
      what: "a test",
      error: new Error("wrapped", { cause: new Error("below") }),
      ending: "plain",
    });
    const detail: unknown = JSON.parse(String(info.mock.calls[0]?.[1]));
    expect(detail).toEqual({ name: "Error", message: "wrapped", cause: { name: "Error", message: "below" } });
  });
});
