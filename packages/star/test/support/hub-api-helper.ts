import assert from "node:assert/strict";

import type { HubApi } from "@star/api/rpc";
import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
} from "@star/protocol";
import { hc } from "hono/client";

export function createHubReadClient(
  baseUrl: string,
  readToken: string,
): ReturnType<typeof hc<HubApi>> {
  return hc<HubApi>(baseUrl, {
    headers: { authorization: `Bearer ${readToken}` },
  });
}

export function assertHubProtocolV2(response: {
  readonly headers: Headers;
}): void {
  assert.equal(
    response.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
    HUB_ARCHIVE_PROTOCOL_VERSION,
  );
}
