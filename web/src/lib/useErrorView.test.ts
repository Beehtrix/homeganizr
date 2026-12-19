import { renderHook } from "@testing-library/react";
import { expect, test } from "vitest";
import { useErrorView } from "./useErrorView";

test("keeps the view while a failed read retries without data, and clears it when data lands", () => {
  const { result, rerender } = renderHook(
    ({ isError, hasData }: { isError: boolean; hasData: boolean }) => useErrorView(isError, hasData),
    { initialProps: { isError: true, hasData: false } },
  );

  expect(result.current).toBe(true); // the first read failed
  rerender({ isError: false, hasData: false }); // the retry is pending again
  expect(result.current).toBe(true);
  rerender({ isError: false, hasData: true }); // the retry landed
  expect(result.current).toBe(false);
});

test("a pending first read shows loading, and a later failure shows the view", () => {
  const { result, rerender } = renderHook(
    ({ isError, hasData }: { isError: boolean; hasData: boolean }) => useErrorView(isError, hasData),
    { initialProps: { isError: false, hasData: false } },
  );

  expect(result.current).toBe(false);
  rerender({ isError: true, hasData: false });
  expect(result.current).toBe(true);
});

test("a list shown during a refused refresh keeps the error view, and a later success clears it", () => {
  const { result, rerender } = renderHook(
    ({ isError, hasData }: { isError: boolean; hasData: boolean }) => useErrorView(isError, hasData),
    { initialProps: { isError: true, hasData: true } },
  );

  expect(result.current).toBe(true);
  rerender({ isError: false, hasData: true });
  expect(result.current).toBe(false);
});
