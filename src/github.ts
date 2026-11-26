// GitHub side: which pull request the run belongs to, and the one sticky comment (found by its hidden marker, created once,
// then edited on every push). Plain REST calls with the workflow's token (https://docs.github.com/en/rest/issues/comments).
import { readFileSync } from "node:fs";
import type { Env } from "./runtime";
import type { Fetch } from "./api";
import { MARKER } from "./state";

export interface PullContext {
  owner: string;
  repo: string;
  /** The pull request number, when the run belongs to one. */
  number?: number;
  /** The commit the run checks (the pull request head, the deployment's commit, else GITHUB_SHA). */
  sha?: string;
  event: string;
  /** The pull request comes from a fork (its workflow gets no secrets and a read-only token). */
  fromFork: boolean;
}

interface EventPayload {
  pull_request?: { number?: number; head?: { sha?: string; repo?: { full_name?: string } }; base?: { repo?: { full_name?: string } } };
  deployment?: { sha?: string };
  deployment_status?: { environment_url?: string; target_url?: string };
}

export function readEvent(env: Env): EventPayload {
  if (!env.GITHUB_EVENT_PATH) return {};
  try {
    return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as EventPayload;
  } catch {
    return {};
  }
}

export function pullContext(env: Env, event: EventPayload = readEvent(env)): PullContext {
  const [owner = "", repo = ""] = (env.GITHUB_REPOSITORY ?? "").split("/");
  const pr = event.pull_request;
  const head = pr?.head?.repo?.full_name;
  const base = pr?.base?.repo?.full_name;
  return {
    owner,
    repo,
    ...(typeof pr?.number === "number" ? { number: pr.number } : {}),
    ...((pr?.head?.sha ?? event.deployment?.sha ?? env.GITHUB_SHA) ? { sha: pr?.head?.sha ?? event.deployment?.sha ?? env.GITHUB_SHA } : {}),
    event: env.GITHUB_EVENT_NAME ?? "",
    fromFork: !!head && !!base && head !== base,
  };
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export interface Comment {
  id: number;
  body: string;
  user?: { login?: string; type?: string };
}

export class GitHubClient {
  private readonly api: string;
  private readonly fetchImpl: Fetch;
  private readonly userAgent: string;

  constructor(
    private readonly token: string,
    private readonly ctx: Pick<PullContext, "owner" | "repo">,
    options: { apiUrl?: string; fetch?: Fetch; userAgent: string },
  ) {
    this.api = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.userAgent = options.userAgent;
  }

  private async call<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": this.userAgent,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new GitHubError(0, `GitHub could not be reached: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await response.text();
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed.message === "string") message = `${parsed.message} (HTTP ${response.status})`;
      } catch {
        // keep the status
      }
      throw new GitHubError(response.status, `GitHub ${method} ${path.split("?")[0]}: ${message}`);
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  private repoPath = () => `/repos/${encodeURIComponent(this.ctx.owner)}/${encodeURIComponent(this.ctx.repo)}`;

  /** The open pull request of a commit (deployment_status runs carry no pull request). */
  async pullForCommit(sha: string): Promise<number | undefined> {
    const pulls = await this.call<{ number: number; state: string }[]>("GET", `${this.repoPath()}/commits/${encodeURIComponent(sha)}/pulls`);
    return pulls.find((p) => p.state === "open")?.number;
  }

  /** The action's earlier comment: the marker comment written by a bot (the workflow token), else any marker comment. */
  async findComment(number: number): Promise<Comment | undefined> {
    const found: Comment[] = [];
    for (let page = 1; page <= 20; page++) {
      const list = await this.call<Comment[]>("GET", `${this.repoPath()}/issues/${number}/comments?per_page=100&page=${page}`);
      found.push(...list.filter((c) => typeof c.body === "string" && c.body.startsWith(MARKER)));
      if (list.length < 100) break;
    }
    return found.find((c) => c.user?.type === "Bot") ?? found[0];
  }

  createComment(number: number, body: string): Promise<Comment> {
    return this.call<Comment>("POST", `${this.repoPath()}/issues/${number}/comments`, { body });
  }

  updateComment(id: number, body: string): Promise<Comment> {
    return this.call<Comment>("PATCH", `${this.repoPath()}/issues/comments/${id}`, { body });
  }

  /** Edits the earlier comment, or creates one when there is none or it cannot be edited (403/404). */
  async upsertComment(number: number, body: string, existing?: Comment): Promise<{ id: number; created: boolean }> {
    if (existing) {
      try {
        return { id: (await this.updateComment(existing.id, body)).id, created: false };
      } catch (e) {
        if (!(e instanceof GitHubError) || (e.status !== 403 && e.status !== 404)) throw e;
      }
    }
    return { id: (await this.createComment(number, body)).id, created: true };
  }
}
