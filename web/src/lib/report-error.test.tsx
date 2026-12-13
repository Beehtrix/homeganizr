import { render } from "@testing-library/react";
import { QueryCache, QueryClient, MutationCache } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ServerMessage } from "../api/serverMessage";
import { publicKey } from "./queryKeys";
import { ErrorBoundary } from "./ErrorBoundary";
import { installGlobalErrorReporting, reportError } from "./report-error";
import { startErrorReporting } from "./start";

// The test runner treats an uncancelled window error as a failure of the run.
const swallow = (e: Event) => e.preventDefault();
let cleanups: Array<() => void> = [];

beforeEach(() => {
  window.addEventListener("error", swallow);
});

afterEach(() => {
  cleanups.forEach((c) => c());
  cleanups = [];
  window.removeEventListener("error", swallow);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("logs to the console in development with a context label", () => {
  vi.stubEnv("DEV", true);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const err = new Error("boom");
  reportError(err, "somewhere");
  expect(spy).toHaveBeenCalledWith("[somewhere]", err);
});

test("stays quiet in production", () => {
  vi.stubEnv("DEV", false);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  reportError(new Error("boom"), "somewhere");
  expect(spy).not.toHaveBeenCalled();
});

test("the error boundary reports a render error", () => {
  vi.stubEnv("DEV", true);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const err = new Error("render boom");
  function Bad(): never {
    throw err;
  }
  render(
    <ErrorBoundary>
      <Bad />
    </ErrorBoundary>,
  );
  expect(spy).toHaveBeenCalledWith("[render error]", err);
});

test("the global listeners report errors and rejections, and can be removed", () => {
  vi.stubEnv("DEV", true);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const remove = installGlobalErrorReporting();
  cleanups.push(remove);
  const err = new Error("uncaught");
  window.dispatchEvent(new ErrorEvent("error", { error: err, cancelable: true }));
  expect(spy).toHaveBeenCalledWith("[window error]", err);
  const reason = new Error("rejected");
  const rejection = new Event("unhandledrejection") as PromiseRejectionEvent;
  Object.defineProperty(rejection, "reason", { value: reason });
  window.dispatchEvent(rejection);
  expect(spy).toHaveBeenCalledWith("[unhandled rejection]", reason);
  remove();
  spy.mockClear();
  window.dispatchEvent(new ErrorEvent("error", { error: err, cancelable: true }));
  expect(spy).not.toHaveBeenCalled();
});

test("the query client reports failed queries and mutations", async () => {
  vi.stubEnv("DEV", true);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const { createQueryClient } = await import("./query-client");
  const client: QueryClient = createQueryClient();
  expect(client.getQueryCache()).toBeInstanceOf(QueryCache);
  expect(client.getMutationCache()).toBeInstanceOf(MutationCache);
  const qErr = new Error("query failed");
  await client
    .fetchQuery({ queryKey: publicKey("any", "x"), queryFn: () => Promise.reject(qErr), retry: false })
    .catch(() => {});
  expect(spy).toHaveBeenCalledWith("[query error]", qErr);
  const mErr = new Error("mutation failed");
  await client
    .getMutationCache()
    .build(client, { mutationFn: () => Promise.reject(mErr) })
    .execute(undefined)
    .catch(() => {});
  expect(spy).toHaveBeenCalledWith("[mutation error]", mErr);
});

test("an answer the server made for the person (4xx) is not reported; 5xx and network failures are", async () => {
  vi.stubEnv("DEV", true);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const { createQueryClient } = await import("./query-client");
  const client = createQueryClient();
  const run = (key: string, error: Error) =>
    client
      .fetchQuery({ queryKey: publicKey("any", key), queryFn: () => Promise.reject(error), retry: false })
      .catch(() => {});

  await run("refusal", new ServerMessage("Invalid schedule", 422));
  expect(spy).not.toHaveBeenCalled();

  const serverError = new ServerMessage("Broken", 500);
  await run("server", serverError);
  expect(spy).toHaveBeenCalledWith("[query error]", serverError);

  const network = new TypeError("Failed to fetch");
  await run("network", network);
  expect(spy).toHaveBeenCalledWith("[query error]", network);

  const refusal = new ServerMessage("Not allowed", 403);
  await client
    .getMutationCache()
    .build(client, { mutationFn: () => Promise.reject(refusal) })
    .execute(undefined)
    .catch(() => {});
  expect(spy).not.toHaveBeenCalledWith("[mutation error]", refusal);
  const failed = new ServerMessage("Broken", 503);
  await client
    .getMutationCache()
    .build(client, { mutationFn: () => Promise.reject(failed) })
    .execute(undefined)
    .catch(() => {});
  expect(spy).toHaveBeenCalledWith("[mutation error]", failed);
});

test("start-up installs the listeners, removes them on hot reload, and returns a reporting query client", async () => {
  vi.stubEnv("DEV", true);
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  let dispose: () => void = () => {};
  const client = startErrorReporting({ dispose: (cb) => (dispose = cb) });
  cleanups.push(() => dispose());
  const err = new Error("uncaught");
  window.dispatchEvent(new ErrorEvent("error", { error: err, cancelable: true }));
  expect(spy).toHaveBeenCalledWith("[window error]", err);
  const qErr = new Error("query failed");
  await client
    .fetchQuery({ queryKey: publicKey("any", "y"), queryFn: () => Promise.reject(qErr), retry: false })
    .catch(() => {});
  expect(spy).toHaveBeenCalledWith("[query error]", qErr);
  dispose();
  spy.mockClear();
  window.dispatchEvent(new ErrorEvent("error", { error: err, cancelable: true }));
  expect(spy).not.toHaveBeenCalled();
});
