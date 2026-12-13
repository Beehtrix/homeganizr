import { useState } from "react";

/**
 * Whether a screen shows its "could not load" view. The view stays while the
 * retry of a first read that failed is on its way: a retried read is "pending"
 * again, and swapping the view for the loading line removes the focused "Try
 * again" key under the member. Once the read lands the view goes, and the screen
 * puts focus somewhere that stays (#157).
 */
export function useErrorView(isError: boolean, hasData: boolean): boolean {
  const [failedBefore, setFailedBefore] = useState(false);
  if (isError && !failedBefore) setFailedBefore(true);
  if (hasData && !isError && failedBefore) setFailedBefore(false);
  return isError || (failedBefore && !hasData);
}
