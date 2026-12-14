import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";

let server: ReturnType<typeof mockSession>;
const patch = "PATCH /api/v1/me";
const formatKey = (format: number) => screen.getByRole("radio", { name: new RegExp(`^${format}-hour`) });
afterEach(() => server.restore());

test("House shows the effective format and examples, and pressing a key twice saves once", async () => {
  let reply!: (response: Response) => void;
  server = mockSession(sam, { [patch]: () => new Promise<Response>((resolve) => (reply = resolve)) });
  renderApp("/house");
  const panel = await screen.findByRole("region", { name: "Time format" });
  expect(
    screen
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent)
      .slice(-4),
  ).toEqual(["Language", "Time format", "Agents", "Devices"]);
  expect(within(panel).getByText("8:00 PM")).toBeVisible();
  expect(within(panel).getByText("20:00")).toBeVisible();
  expect(formatKey(12)).toBeChecked();

  const key = formatKey(24);
  act(() => {
    key.click();
    key.click();
  });
  await waitFor(() => expect(key).toHaveAttribute("aria-disabled", "true"));
  await waitFor(() => expect(reply).toBeDefined());
  expect(server.bodies[patch]).toEqual([{ time_format: "h24" }]);
  expect(formatKey(12)).toBeChecked();
  await act(async () =>
    reply(json(200, { ...sam, version: 2, member: { ...sam.member, time_format: "h24", chosen_time_format: "h24" } })),
  );
  await waitFor(() => expect(key).toBeChecked());
  expect(key).not.toHaveAttribute("aria-disabled");
});

test("a member can choose the effective default, and a refused change leaves it lit", async () => {
  const user = userEvent.setup();
  server = mockSession(sam, {
    [patch]: () =>
      server.bodies[patch].length === 1
        ? json(422, { code: "invalid_time_format", message: "Choose a time format." })
        : json(200, { ...sam, version: 2, member: { ...sam.member, chosen_time_format: "h12" } }),
  });
  renderApp("/house");
  await screen.findByRole("region", { name: "Time format" });
  await user.click(formatKey(24));
  expect(await screen.findByText("Choose a time format.")).toBeVisible();
  expect(formatKey(12)).toBeChecked();
  await user.click(formatKey(12));
  await waitFor(() => expect(screen.queryByText("Choose a time format.")).toBeNull());
  await waitFor(() => expect(server.bodies[patch]).toEqual([{ time_format: "h24" }, { time_format: "h12" }]));
  expect(formatKey(12)).toBeChecked();
});

test("returning to House shows a pending time format save and its refusal", async () => {
  const user = userEvent.setup();
  let reply!: (response: Response) => void;
  server = mockSession(sam, { [patch]: () => new Promise<Response>((resolve) => (reply = resolve)) });
  const { navigate } = renderApp("/house");
  await screen.findByRole("region", { name: "Time format" });
  await user.click(formatKey(24));
  await waitFor(() => expect(reply).toBeDefined());
  await act(async () => navigate("/now"));
  await screen.findByRole("heading", { level: 1, name: "Now" });
  await act(async () => navigate("/house"));
  const panel = await screen.findByRole("region", { name: "Time format" });
  expect(formatKey(12)).toHaveAttribute("aria-disabled", "true");
  expect(formatKey(24)).toHaveAttribute("aria-disabled", "true");
  await user.click(formatKey(12));
  expect(server.bodies[patch]).toEqual([{ time_format: "h24" }]);

  await act(async () => reply(json(422, { code: "invalid_time_format", message: "Choose a time format." })));
  expect(await within(within(panel).getByRole("status")).findByText("Choose a time format.")).toBeVisible();
  expect(formatKey(24)).not.toHaveAttribute("aria-disabled");
  expect(formatKey(12)).toBeChecked();
});
