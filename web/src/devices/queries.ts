import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { ensureOk, serverError } from "../api/request";
import { ServerMessage } from "../api/serverMessage";
import type { components } from "../api/gen/schema";
import { invalidateEntries, memberKey } from "../lib/queryKeys";
import { holdSessionEnd, inSession, signOutTimeout } from "../session/queries";

export type Device = components["schemas"]["Device"];
export type BrowserFamily = components["schemas"]["BrowserFamily"];
export type SystemFamily = components["schemas"]["SystemFamily"];

export const deviceKeys = {
  /** The signed-in member's own devices. The browser and system are words the app writes, not server text: no language ("any"). */
  list: memberKey("any", "devices"),
};

export const devicesQuery = () =>
  queryOptions({
    queryKey: deviceKeys.list,
    queryFn: async ({ signal }): Promise<Device[]> => ensureOk(await api.GET("/api/v1/devices", { signal })),
    // `devices.changed` keeps it current and a reconnect refetches it. "Last used" moves with use that sends no message
    // at all, so the list is read again whenever the window comes back to the front.
    staleTime: 0,
  });

export const useDevices = () => useQuery(devicesQuery());

/** `devices.changed` carries nothing: it says the member's devices are out of date. */
export function applyDevicesChanged(queryClient: QueryClient) {
  void invalidateEntries(queryClient, { queryKey: deviceKeys.list, exact: true });
}

/** Why a request to remove a device was refused. "failed" is anything else, and carries the server's words when it has them. */
export type DeviceRefusal = "device_not_found" | "current_device" | "too_many_requests" | "failed";

export function deviceRefusalOf(error: unknown): { reason: DeviceRefusal; message: string } {
  const message = error instanceof ServerMessage ? error.message : "";
  if (error instanceof ServerMessage) {
    if (error.code === "device_not_found") return { reason: "device_not_found", message };
    if (error.code === "current_device") return { reason: "current_device", message };
    if (error.status === 429) return { reason: "too_many_requests", message };
  }
  return { reason: "failed", message };
}

/**
 * Removes one of the member's devices. The list is read again when the request settles, whatever the answer, and only
 * while the session it was sent in is still the current one.
 */
export function useRemoveDevice() {
  const queryClient = useQueryClient();
  return async (deviceId: string): Promise<void> => {
    const here = inSession(queryClient);
    try {
      const res = await api.DELETE("/api/v1/devices/{deviceId}", { params: { path: { deviceId } } });
      if (res.error !== undefined) throw serverError(res.error, res.response.status);
    } finally {
      here(() => void invalidateEntries(queryClient, { queryKey: deviceKeys.list, exact: true }));
    }
  };
}

/**
 * Signs the member out of every device but this one (signOutOtherDevices). The answer replaces this browser's session
 * and sets its new cookies, so, until the answer has been seen, a `session.ended` in this window or in another tab of
 * this browser is not taken for the end of the member's sign-in (see `holdSessionEnd`). The list is read again when the
 * request settles, whatever the answer, and only while the session it was sent in is still the current one.
 */
export function useSignOutOtherDevices() {
  const queryClient = useQueryClient();
  return async (): Promise<void> => {
    const here = inSession(queryClient);
    const release = holdSessionEnd(queryClient);
    // A request that never answers is given up on after as long as a sign-out is, so the hold is not kept for ever.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), signOutTimeout);
    try {
      const res = await api.POST("/api/v1/devices/sign-out-others", { signal: abort.signal });
      if (res.error !== undefined) throw serverError(res.error, res.response.status);
      if (!res.response.ok) throw new Error(`sign-out everywhere else failed (${res.response.status})`);
    } finally {
      clearTimeout(timer);
      release();
      here(() => void invalidateEntries(queryClient, { queryKey: deviceKeys.list, exact: true }));
    }
  };
}
