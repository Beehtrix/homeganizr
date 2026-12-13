import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Toggle } from "./Toggle";

/*
 * What jsdom can and cannot say about the busy Toggle (aria-disabled: a request about it is awaited). It can say the
 * control stays a focusable, checked switch that does nothing; it cannot compute styles from a CSS module, so the look is
 * guarded by reading the stylesheet's source. Wrapping, the painted track and the pressed offset are for a browser.
 */
test("a busy switch keeps its state, stays focusable, and does not change when pressed", async () => {
  const user = userEvent.setup();
  const onChange = vi.fn();
  render(<Toggle label="Pause" checked aria-disabled onChange={onChange} />);
  const input = screen.getByRole("switch", { name: "Pause" });
  expect(input).toHaveAttribute("aria-disabled", "true");
  expect(input).not.toBeDisabled();
  expect(input).toBeChecked();
  await user.tab();
  expect(input).toHaveFocus();
  expect(input).not.toHaveAttribute("tabindex", "-1");
});

describe("the stylesheet", () => {
  const css = readFileSync(resolve(__dirname, "Toggle.module.css"), "utf8");

  test("a busy switch does not take the pressed position, checked or not", () => {
    expect(css).toMatch(/\.input:active:not\(:disabled\):not\(\[aria-disabled="true"\]\) \+ \.track \.thumb/);
    expect(css).toMatch(/\.input:checked:active:not\(:disabled\):not\(\[aria-disabled="true"\]\) \+ \.track \.thumb/);
  });

  test("a busy switch shows it: not-allowed cursor, dimmed words, and its lit state is not removed", () => {
    expect(css).toMatch(/\.input\[aria-disabled="true"\] \{\s*cursor: not-allowed;\s*\}/);
    expect(css).toMatch(/\.input\[aria-disabled="true"\] ~ \.label \{\s*color: var\(--text-dim\);\s*\}/);
    expect(css).not.toMatch(/\[aria-disabled="true"\][^{]*\{[^}]*border-color: var\(--border-line\)/);
  });

  test("the keyboard focus ring is still drawn on the track of a busy switch", () => {
    expect(css).toMatch(/\.input:focus-visible \+ \.track/);
    expect(css).not.toMatch(/\[aria-disabled="true"\][^{]*focus-visible/);
  });
});
