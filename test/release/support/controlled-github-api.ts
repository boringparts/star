import { createHash } from "node:crypto";
import http from "node:http";

export type RecordedGitHubRequest = {
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly query: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly authorizationPresent: boolean;
  readonly isWrite: boolean;
  readonly bodyText: string;
  readonly bodyJson: unknown;
  readonly timestamp: string;
};

export type GitHubApiFaultSpec = {
  readonly method?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly pathExact?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly body?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly delayMs?: number | undefined;
  readonly remainingHits?: number | undefined;
};

export type StoredGitTagRef = {
  readonly ref: string;
  readonly object: {
    readonly type: "commit" | "tag";
    readonly sha: string;
  };
};

export type StoredAnnotatedTagObject = {
  readonly sha: string;
  readonly tag: string;
  readonly object: {
    readonly type: "commit" | "tag";
    readonly sha: string;
  };
};

export type StoredGitHubRelease = {
  readonly id: number;
  readonly tag_name: string;
  readonly target_commitish: string;
  readonly name: string;
  readonly body: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly make_latest?: string | undefined;
  readonly html_url: string;
};

type RepositoryState = {
  readonly fullName: string;
  readonly commits: Set<string>;
  readonly branches: Map<string, string>;
  readonly tags: Map<string, StoredGitTagRef>;
  readonly tagObjects: Map<string, StoredAnnotatedTagObject>;
  readonly releases: StoredGitHubRelease[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("error", reject);
    req.once("end", () => resolve(Buffer.concat(chunks)));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function syntheticSha(seed: string): string {
  return createHash("sha1").update(seed).digest("hex");
}

/**
 * Local `127.0.0.1:0` HTTP controlled GitHub REST API test server recording all
 * read/write requests and supporting commits, moving branch heads (`HEAD_NEW`),
 * lightweight & annotated tags, paginated releases (`Link` `rel="next"`),
 * draft/prerelease states, token verification, and fault/timeout injection.
 */
export class ControlledGitHubApiServer {
  readonly #server: http.Server;
  readonly #repos = new Map<string, RepositoryState>();
  readonly #requests: RecordedGitHubRequest[] = [];
  readonly #faults: Array<{
    readonly spec: GitHubApiFaultSpec;
    remaining: number | undefined;
  }> = [];
  #baseUrl = "";
  #expectedToken: string | undefined;
  #releasesMaxPageSize = 100;
  #nextReleaseId = 1_000;

  private constructor(server: http.Server) {
    this.#server = server;
  }

  static async start(options?: {
    readonly expectedToken?: string | undefined;
    readonly releasesPageSize?: number | undefined;
  }): Promise<ControlledGitHubApiServer> {
    let instance!: ControlledGitHubApiServer;
    const server = http.createServer((req, res) => {
      void instance.#handleRequest(req, res);
    });
    instance = new ControlledGitHubApiServer(server);
    instance.#expectedToken = options?.expectedToken;
    if (options?.releasesPageSize !== undefined) {
      instance.#releasesMaxPageSize = options.releasesPageSize;
    }

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("ControlledGitHubApiServer failed to bind TCP port.");
    }
    instance.#baseUrl = `http://127.0.0.1:${String(address.port)}`;
    return instance;
  }

  get url(): string {
    return this.#baseUrl;
  }

  get requests(): readonly RecordedGitHubRequest[] {
    return this.#requests;
  }

  get writeRequests(): readonly RecordedGitHubRequest[] {
    return this.#requests.filter((req) => req.isWrite);
  }

  clearRequests(): void {
    this.#requests.length = 0;
  }

  setExpectedToken(token: string | undefined): void {
    this.#expectedToken = token;
  }

  setReleasesPageSize(pageSize: number): void {
    this.#releasesMaxPageSize = Math.max(1, pageSize);
  }

  addFault(spec: GitHubApiFaultSpec): void {
    this.#faults.push({
      spec,
      remaining: spec.remainingHits,
    });
  }

  clearFaults(): void {
    this.#faults.length = 0;
  }

  seedCommit(repository: string, commitSha: string): void {
    const repo = this.#getOrCreateRepo(repository);
    repo.commits.add(commitSha.toLowerCase());
  }

  seedBranchHead(
    repository: string,
    branchName: string,
    commitSha: string,
  ): void {
    const normalized = commitSha.toLowerCase();
    const repo = this.#getOrCreateRepo(repository);
    repo.commits.add(normalized);
    repo.branches.set(branchName, normalized);
  }

  getBranchHead(repository: string, branchName: string): string | undefined {
    return this.#repos.get(repository)?.branches.get(branchName);
  }

  seedLightweightTag(
    repository: string,
    tagName: string,
    commitSha: string,
  ): void {
    const normalized = commitSha.toLowerCase();
    const repo = this.#getOrCreateRepo(repository);
    repo.tags.set(tagName, {
      ref: `refs/tags/${tagName}`,
      object: {
        type: "commit",
        sha: normalized,
      },
    });
  }

  seedAnnotatedTag(
    repository: string,
    tagName: string,
    targetCommitSha: string,
    options?: {
      readonly tagObjectSha?: string | undefined;
      readonly intermediateTagShas?: readonly string[] | undefined;
      readonly cyclic?: boolean | undefined;
    },
  ): string {
    const normalizedTarget = targetCommitSha.toLowerCase();
    const repo = this.#getOrCreateRepo(repository);
    const outerTagSha = (
      options?.tagObjectSha ??
      syntheticSha(`annotated:${repository}:${tagName}:${normalizedTarget}`)
    ).toLowerCase();

    const chain = [outerTagSha, ...(options?.intermediateTagShas ?? [])].map(
      (s) => s.toLowerCase(),
    );
    for (let idx = 0; idx < chain.length; idx += 1) {
      const currentSha = chain[idx]!;
      const nextSha = chain[idx + 1];
      if (nextSha !== undefined) {
        repo.tagObjects.set(currentSha, {
          sha: currentSha,
          tag: tagName,
          object: { type: "tag", sha: nextSha },
        });
      } else if (options?.cyclic === true) {
        repo.tagObjects.set(currentSha, {
          sha: currentSha,
          tag: tagName,
          object: { type: "tag", sha: chain[0]! },
        });
      } else {
        repo.tagObjects.set(currentSha, {
          sha: currentSha,
          tag: tagName,
          object: { type: "commit", sha: normalizedTarget },
        });
      }
    }

    repo.tags.set(tagName, {
      ref: `refs/tags/${tagName}`,
      object: {
        type: "tag",
        sha: outerTagSha,
      },
    });
    return outerTagSha;
  }

  seedRelease(
    repository: string,
    input: {
      readonly id?: number | undefined;
      readonly tag_name: string;
      readonly target_commitish: string;
      readonly name?: string | undefined;
      readonly body: string;
      readonly draft?: boolean | undefined;
      readonly prerelease?: boolean | undefined;
      readonly make_latest?: string | undefined;
      readonly html_url?: string | undefined;
    },
  ): StoredGitHubRelease {
    const repo = this.#getOrCreateRepo(repository);
    const id = input.id ?? ++this.#nextReleaseId;
    const stored: StoredGitHubRelease = {
      id,
      tag_name: input.tag_name,
      target_commitish: input.target_commitish,
      name: input.name ?? `Star ${input.tag_name}`,
      body: input.body,
      draft: input.draft ?? false,
      prerelease: input.prerelease ?? false,
      ...(input.make_latest !== undefined
        ? { make_latest: input.make_latest }
        : {}),
      html_url:
        input.html_url ??
        `https://github.com/${repository}/releases/tag/${encodeURIComponent(input.tag_name)}`,
    };
    repo.releases.push(stored);
    return stored;
  }

  getStoredTagRef(
    repository: string,
    tagName: string,
  ): StoredGitTagRef | undefined {
    return this.#repos.get(repository)?.tags.get(tagName);
  }

  listStoredTags(repository: string): readonly string[] {
    const repo = this.#repos.get(repository);
    if (repo === undefined) {
      return [];
    }
    return [...repo.tags.keys()].toSorted();
  }

  listStoredReleases(repository: string): readonly StoredGitHubRelease[] {
    return [...(this.#repos.get(repository)?.releases ?? [])];
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }

  #getOrCreateRepo(fullName: string): RepositoryState {
    let repo = this.#repos.get(fullName);
    if (repo === undefined) {
      repo = {
        fullName,
        commits: new Set(),
        branches: new Map(),
        tags: new Map(),
        tagObjects: new Map(),
        releases: [],
      };
      this.#repos.set(fullName, repo);
    }
    return repo;
  }

  #matchFault(
    method: string,
    pathname: string,
  ): GitHubApiFaultSpec | undefined {
    for (let index = 0; index < this.#faults.length; index += 1) {
      const entry = this.#faults[index]!;
      if (entry.remaining !== undefined && entry.remaining <= 0) {
        continue;
      }
      const { spec } = entry;
      if (
        spec.method !== undefined &&
        spec.method.toUpperCase() !== method.toUpperCase()
      ) {
        continue;
      }
      if (spec.pathExact !== undefined && pathname !== spec.pathExact) {
        continue;
      }
      if (
        spec.pathPrefix !== undefined &&
        !pathname.startsWith(spec.pathPrefix)
      ) {
        continue;
      }
      if (entry.remaining !== undefined) {
        entry.remaining -= 1;
        if (entry.remaining <= 0) {
          this.#faults.splice(index, 1);
        }
      }
      return spec;
    }
    return undefined;
  }

  #isAuthorized(req: http.IncomingMessage): boolean {
    if (this.#expectedToken === undefined) {
      return true;
    }
    const auth = req.headers.authorization;
    if (typeof auth !== "string") {
      return false;
    }
    const bearerMatch = /^Bearer\s+(.+)$/iu.exec(auth);
    const tokenMatch = /^token\s+(.+)$/iu.exec(auth);
    const provided = bearerMatch?.[1]?.trim() ?? tokenMatch?.[1]?.trim();
    return provided === this.#expectedToken;
  }

  async #handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, this.#baseUrl);
    const pathname = parsedUrl.pathname;
    const isWrite =
      method === "POST" ||
      method === "PUT" ||
      method === "PATCH" ||
      method === "DELETE";

    const bodyBuffer = await readRequestBody(req);
    const bodyText = bodyBuffer.toString("utf8");
    let bodyJson: unknown;
    if (bodyText.trim().length > 0) {
      try {
        bodyJson = JSON.parse(bodyText) as unknown;
      } catch {
        bodyJson = undefined;
      }
    }

    this.#requests.push({
      method,
      url: rawUrl,
      pathname,
      query: parsedUrl.search,
      headers: { ...req.headers },
      authorizationPresent: req.headers.authorization !== undefined,
      isWrite,
      bodyText,
      bodyJson,
      timestamp: new Date().toISOString(),
    });

    const fault = this.#matchFault(method, pathname);
    if (fault !== undefined) {
      if (fault.delayMs !== undefined && fault.delayMs > 0) {
        await sleep(fault.delayMs);
        if (res.writableEnded || res.destroyed) {
          return;
        }
      }
      if (fault.statusCode !== undefined) {
        res.writeHead(fault.statusCode, {
          "content-type": "application/json",
          ...fault.headers,
        });
        res.end(
          fault.body ??
            JSON.stringify({
              message: `Injected GitHub API fault HTTP ${String(fault.statusCode)}`,
            }),
        );
        return;
      }
      if (fault.body !== undefined) {
        res.writeHead(200, {
          "content-type": "application/json",
          ...fault.headers,
        });
        res.end(fault.body);
        return;
      }
    }

    if (!this.#isAuthorized(req)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }

    // GET /repos/:owner/:repo/commits/:sha
    const commitMatch = /^\/repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)$/u.exec(
      pathname,
    );
    if (method === "GET" && commitMatch !== null) {
      const repoSlug = `${decodeURIComponent(commitMatch[1]!)}/${decodeURIComponent(commitMatch[2]!)}`;
      const commitSha = decodeURIComponent(commitMatch[3]!).toLowerCase();
      const repo = this.#repos.get(repoSlug);
      if (repo === undefined || !repo.commits.has(commitSha)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ message: `No commit found for SHA: ${commitSha}` }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          sha: commitSha,
          commit: { message: "Verified product commit" },
        }),
      );
      return;
    }

    // GET /repos/:owner/:repo/git/ref/tags/:tagName
    const tagRefMatch =
      /^\/repos\/([^/]+)\/([^/]+)\/git\/ref\/tags\/(.+)$/u.exec(pathname);
    if (method === "GET" && tagRefMatch !== null) {
      const repoSlug = `${decodeURIComponent(tagRefMatch[1]!)}/${decodeURIComponent(tagRefMatch[2]!)}`;
      const tagName = decodeURIComponent(tagRefMatch[3]!);
      const storedTag = this.#repos.get(repoSlug)?.tags.get(tagName);
      if (storedTag === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ref: storedTag.ref,
          url: `${this.#baseUrl}${pathname}`,
          object: storedTag.object,
        }),
      );
      return;
    }

    // GET /repos/:owner/:repo/git/tags/:tagSha
    const annotatedTagMatch =
      /^\/repos\/([^/]+)\/([^/]+)\/git\/tags\/([^/]+)$/u.exec(pathname);
    if (method === "GET" && annotatedTagMatch !== null) {
      const repoSlug = `${decodeURIComponent(annotatedTagMatch[1]!)}/${decodeURIComponent(annotatedTagMatch[2]!)}`;
      const tagSha = decodeURIComponent(annotatedTagMatch[3]!).toLowerCase();
      const tagObj = this.#repos.get(repoSlug)?.tagObjects.get(tagSha);
      if (tagObj === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(tagObj));
      return;
    }

    // POST /repos/:owner/:repo/git/refs
    const createRefMatch = /^\/repos\/([^/]+)\/([^/]+)\/git\/refs$/u.exec(
      pathname,
    );
    if (method === "POST" && createRefMatch !== null) {
      const repoSlug = `${decodeURIComponent(createRefMatch[1]!)}/${decodeURIComponent(createRefMatch[2]!)}`;
      if (
        !isRecord(bodyJson) ||
        typeof bodyJson.ref !== "string" ||
        !bodyJson.ref.startsWith("refs/tags/") ||
        typeof bodyJson.sha !== "string" ||
        !/^[0-9a-f]{40}$/iu.test(bodyJson.sha)
      ) {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Invalid ref creation payload" }));
        return;
      }
      const tagName = bodyJson.ref.slice("refs/tags/".length);
      const commitSha = bodyJson.sha.toLowerCase();
      const repo = this.#getOrCreateRepo(repoSlug);
      if (!repo.commits.has(commitSha)) {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Object does not exist" }));
        return;
      }
      if (repo.tags.has(tagName)) {
        res.writeHead(422, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Reference already exists" }));
        return;
      }
      const created: StoredGitTagRef = {
        ref: bodyJson.ref,
        object: { type: "commit", sha: commitSha },
      };
      repo.tags.set(tagName, created);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ref: created.ref,
          url: `${this.#baseUrl}/repos/${repoSlug}/git/ref/tags/${encodeURIComponent(tagName)}`,
          object: created.object,
        }),
      );
      return;
    }

    // GET /repos/:owner/:repo/releases/tags/:tagName
    const releaseByTagMatch =
      /^\/repos\/([^/]+)\/([^/]+)\/releases\/tags\/(.+)$/u.exec(pathname);
    if (method === "GET" && releaseByTagMatch !== null) {
      const repoSlug = `${decodeURIComponent(releaseByTagMatch[1]!)}/${decodeURIComponent(releaseByTagMatch[2]!)}`;
      const tagName = decodeURIComponent(releaseByTagMatch[3]!);
      const repo = this.#repos.get(repoSlug);
      // GitHub's `/releases/tags/{tag}` omits draft releases; only `/releases` returns drafts.
      const release = repo?.releases.find(
        (entry) => entry.tag_name === tagName && !entry.draft,
      );
      if (release === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(release));
      return;
    }

    // GET / POST /repos/:owner/:repo/releases
    const releasesMatch = /^\/repos\/([^/]+)\/([^/]+)\/releases$/u.exec(
      pathname,
    );
    if (releasesMatch !== null) {
      const repoSlug = `${decodeURIComponent(releasesMatch[1]!)}/${decodeURIComponent(releasesMatch[2]!)}`;
      const repo = this.#getOrCreateRepo(repoSlug);

      if (method === "GET") {
        const requestedPerPage = Number.parseInt(
          parsedUrl.searchParams.get("per_page") ?? "100",
          10,
        );
        const pageSize = Math.min(
          Number.isSafeInteger(requestedPerPage) && requestedPerPage > 0
            ? requestedPerPage
            : 100,
          this.#releasesMaxPageSize,
        );
        const requestedPage = Number.parseInt(
          parsedUrl.searchParams.get("page") ?? "1",
          10,
        );
        const page =
          Number.isSafeInteger(requestedPage) && requestedPage > 0
            ? requestedPage
            : 1;
        const start = (page - 1) * pageSize;
        const end = start + pageSize;
        const pageItems = repo.releases.slice(start, end);
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (end < repo.releases.length) {
          const nextUrl = `${this.#baseUrl}${pathname}?per_page=${String(pageSize)}&page=${String(page + 1)}`;
          headers.link = `<${nextUrl}>; rel="next"`;
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify(pageItems));
        return;
      }

      if (method === "POST") {
        if (
          !isRecord(bodyJson) ||
          typeof bodyJson.tag_name !== "string" ||
          bodyJson.tag_name.length === 0 ||
          typeof bodyJson.body !== "string"
        ) {
          res.writeHead(422, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ message: "Invalid release creation payload" }),
          );
          return;
        }
        const duplicatePublished = repo.releases.some(
          (entry) => entry.tag_name === bodyJson.tag_name && !entry.draft,
        );
        if (duplicatePublished && bodyJson.draft !== true) {
          res.writeHead(422, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: "Validation Failed",
              errors: [
                {
                  resource: "Release",
                  code: "already_exists",
                  field: "tag_name",
                },
              ],
            }),
          );
          return;
        }

        const stored = this.seedRelease(repoSlug, {
          tag_name: bodyJson.tag_name,
          target_commitish:
            typeof bodyJson.target_commitish === "string"
              ? bodyJson.target_commitish
              : "main",
          name:
            typeof bodyJson.name === "string"
              ? bodyJson.name
              : bodyJson.tag_name,
          body: bodyJson.body,
          draft: bodyJson.draft === true,
          prerelease: bodyJson.prerelease === true,
          ...(typeof bodyJson.make_latest === "string"
            ? { make_latest: bodyJson.make_latest }
            : {}),
        });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify(stored));
        return;
      }
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        message: `Unsupported route ${method} ${pathname}`,
      }),
    );
  }
}
