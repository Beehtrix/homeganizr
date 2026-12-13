import { setTimeout as sleep } from "node:timers/promises";

type Recipient = { Address: string };
type Summary = { ID: string; To: Recipient[] };
type Message = { To: Recipient[]; Text: string; HTML: string };

/** Poll Mailpit by exact recipient. The inbox is shared with other tests and work in this checkout. */
export async function waitForSignupMail(recipient: string, previousId?: string) {
  const search = new URL("/api/v1/search", `http://localhost:${process.env.MAILPIT_WEB_PORT ?? 8025}`);
  search.searchParams.set("query", `to:${recipient}`);
  const deliveredTo = (message: { To: Recipient[] }) => message.To.some(({ Address }) => Address === recipient);
  const deadline = Date.now() + 10_000;
  do {
    const result = await fetch(search, { signal: AbortSignal.timeout(2_000) });
    if (!result.ok) throw new Error(`Mailpit search failed (${result.status})`);
    const { messages } = (await result.json()) as { messages: Summary[] };
    const summary = messages.find((message) => deliveredTo(message) && message.ID !== previousId);
    if (summary) {
      const detail = await fetch(new URL(`/api/v1/message/${encodeURIComponent(summary.ID)}`, search), {
        signal: AbortSignal.timeout(2_000),
      });
      if (!detail.ok) throw new Error(`Mailpit message read failed (${detail.status})`);
      const message = (await detail.json()) as Message;
      if (!deliveredTo(message)) throw new Error("Mailpit returned mail for another recipient");
      const [href, extra] = [...message.HTML.matchAll(/<a\s[^>]*href="([^"]+)"/gi)];
      if (!href || extra || !message.Text.includes(href[1]))
        throw new Error("The signup email needs the same link in text and HTML");
      let link: URL;
      try {
        link = new URL(href[1]);
      } catch {
        throw new Error("The signup email needs an absolute link");
      }
      return { id: summary.ID, link };
    }
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error("No new signup email arrived in Mailpit");
}

/** Report validation failures without printing the email link or token. */
export function confirmationToken(link: URL, origin: string) {
  const match = /^#token=([A-Za-z0-9_-]{43})$/.exec(link.hash);
  if (
    link.origin !== origin ||
    link.pathname !== "/confirm" ||
    link.search ||
    link.username ||
    link.password ||
    !match
  ) {
    throw new Error("The signup email needs a confirmation link on the app's public origin");
  }
  return match[1];
}
