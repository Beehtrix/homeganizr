import { isLogin, isOutsidePermission } from "./rules.mjs";

// A small GitHub REST client (no dependency). The token comes from the environment of the step that needs it.
const API = process.env.GITHUB_API_URL || "https://api.github.com";

export function makeApi(token, fetchImpl = globalThis.fetch) {
  if (!token) throw new Error("no GitHub token in the environment of this step");
  async function request(method, path, body, redirectIsNotFound = false, accept = "application/vnd.github+json") {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
      headers: {
        authorization: `Bearer ${token}`,
        accept,
        "x-github-api-version": "2022-11-28",
        "user-agent": "outside-pr-rules",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // 404: no such thing. 410: it was deleted (an issue can be). Both mean "does not exist". Any other answer is an error.
    if (res.status === 404 || res.status === 410) return { status: res.status, json: null };
    // A redirect is not followed: it can lead to another repository (a transferred issue). It is "not found" only where the
    // caller says so (the issue lookup, `redirectIsNotFound`); for every other read it is an error ("could not check").
    if (res.status >= 300 && res.status < 400) {
      if (method !== "GET" || !redirectIsNotFound) throw new Error(`GitHub API ${method} ${path.split("?")[0]} answered ${res.status}`);
      return { status: res.status, json: null };
    }
    if (!res.ok) throw new Error(`GitHub API ${method} ${path.split("?")[0]} answered ${res.status}`);
    return { status: res.status, json: await res.json() };
  }
  return {
    // null when the resource does not exist (a redirect counts as "does not exist" only with redirectIsNotFound)
    get: async (path, { redirectIsNotFound = false, accept } = {}) => (await request("GET", path, undefined, redirectIsNotFound, accept)).json,
    post: async (path, body) => (await request("POST", path, body)).json,
    patch: async (path, body) => (await request("PATCH", path, body)).json,
    // Reads pages of 100 until a short page or maxPages. pick(json) returns the array of one page.
    async paginate(path, { maxPages = 10, pick = (j) => j } = {}) {
      const out = [];
      for (let page = 1; page <= maxPages; page++) {
        const json = await this.get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
        const items = pick(json) ?? [];
        out.push(...items);
        if (items.length < 100) break;
      }
      return out;
    },
  };
}

// True only when the answer for the login on the repository has both `permission` (the legacy field, where GitHub shows a triage
// role as `read`) and `role_name` exactly `read` or `none`. An error, a missing answer or field, a triage or custom role, a login
// of an unexpected shape or any other value is false: "not known to be outside". Never throws.
export async function readsAsOutsider(api, repo, login) {
  if (!isLogin(login)) return false;
  try {
    const answer = await api.get(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
    return isOutsidePermission(answer?.permission) && isOutsidePermission(answer?.role_name);
  } catch {
    return false;
  }
}

export const MAX_OPEN_PULLS_READ = 1000;

// The open pull requests of one author (the login is compared without case). Fails when there are too many open pull requests to
// read them all: a partial list must never decide which pull requests are the oldest.
export async function openPullsOfAuthor(api, repo, author) {
  const allOpen = await api.paginate(`/repos/${repo}/pulls?state=open`, { maxPages: MAX_OPEN_PULLS_READ / 100 });
  if (allOpen.length >= MAX_OPEN_PULLS_READ) throw new Error("too many open pull requests to count the oldest ones of the author");
  return allOpen.filter((p) => String(p.user?.login).toLowerCase() === author.toLowerCase());
}
