import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { SegmentedControl } from "./SegmentedControl";

const options = [
  { value: "all", label: "Everyone" },
  { value: "mine", label: "Mine" },
  { value: "sam", label: "Sam" },
];

function Single() {
  const [value, setValue] = useState("all");
  return <SegmentedControl legend="Who" name="who" value={value} onChange={setValue} options={options} />;
}

function Multi() {
  const [value, setValue] = useState<string[]>(["mo"]);
  return (
    <SegmentedControl
      legend="Days"
      name="days"
      multiple
      value={value}
      onChange={setValue}
      options={[
        { value: "mo", label: "Mo", accessibleName: "Monday" },
        { value: "tu", label: "Tu", accessibleName: "Tuesday" },
      ]}
    />
  );
}

test("is a labelled group of radios with one selected", () => {
  render(<Single />);
  expect(screen.getByRole("group", { name: "Who" })).toBeInTheDocument();
  expect(screen.getByRole("radio", { name: "Everyone" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Sam" })).not.toBeChecked();
});

test("clicking a key selects it and releases the previous one", async () => {
  const user = userEvent.setup();
  render(<Single />);
  await user.click(screen.getByRole("radio", { name: "Sam" }));
  expect(screen.getByRole("radio", { name: "Sam" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Everyone" })).not.toBeChecked();
});

test("arrow keys move the selection", async () => {
  const user = userEvent.setup();
  render(<Single />);
  await user.tab();
  expect(screen.getByRole("radio", { name: "Everyone" })).toHaveFocus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("radio", { name: "Mine" })).toBeChecked();
});

test("multiple mode keeps several keys down and uses the accessible names", async () => {
  const user = userEvent.setup();
  render(<Multi />);
  expect(screen.getByRole("checkbox", { name: "Monday" })).toBeChecked();
  await user.click(screen.getByRole("checkbox", { name: "Tuesday" }));
  expect(screen.getByRole("checkbox", { name: "Monday" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Tuesday" })).toBeChecked();
  await user.click(screen.getByRole("checkbox", { name: "Monday" }));
  expect(screen.getByRole("checkbox", { name: "Monday" })).not.toBeChecked();
});

test("a disabled key cannot be chosen", async () => {
  const user = userEvent.setup();
  render(
    <SegmentedControl
      legend="Colour"
      name="c"
      value="a"
      onChange={() => {
        throw new Error("should not change");
      }}
      options={[
        { value: "a", label: "A" },
        { value: "b", label: "B", disabled: true },
      ]}
    />,
  );
  await user.click(screen.getByRole("radio", { name: "B" }));
  expect(screen.getByRole("radio", { name: "B" })).toBeDisabled();
});

test("a scrolling row says on which side more keys wait", () => {
  const sizes = { scrollWidth: 600, clientWidth: 300 };
  const spies = [
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(() => sizes.scrollWidth),
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => sizes.clientWidth),
  ];
  try {
    render(
      <SegmentedControl legend="Room" name="room" scroll value="all" onChange={() => undefined} options={options} />,
    );
    const box = screen.getByRole("group", { name: "Room" }).querySelector("[data-more]") as HTMLElement;
    expect(box).toHaveAttribute("data-more", "end");
    box.scrollLeft = 150;
    act(() => void box.dispatchEvent(new Event("scroll")));
    expect(box).toHaveAttribute("data-more", "both");
    box.scrollLeft = 300;
    act(() => void box.dispatchEvent(new Event("scroll")));
    expect(box).toHaveAttribute("data-more", "start");
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
});
