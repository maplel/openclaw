import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  atlasTokenFile,
  readAtlasArm64Release,
  readAtlasToken,
} from "../../infra/atlas-arm64-release.js";
import { readResponseBodySnippet } from "../../infra/http-error-body.js";
import { getUpdateSchedule } from "../../infra/update-status-state.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers } from "./types.js";

const repository = "maplel/openclaw";
const workflow = "/actions/workflows/atlas-sync-stable.yml";
const latestRun = `${workflow}/runs?branch=main&per_page=1`;
const log = createSubsystemLogger("gateway/atlas-sync");
let dispatching = false;

async function github(token: string, endpoint: string, body?: object) {
  const method = body ? "POST" : "GET";
  const response = await fetch(`https://api.github.com/repos/${repository}${endpoint}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2026-03-10",
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const redact = (value: string) =>
      redactSensitiveText(value.replaceAll(token, "[REDACTED]"), { mode: "tools" });
    const requestId = response.headers.get("x-github-request-id");
    const details = await readResponseBodySnippet(response, {
      maxBytes: 8 * 1024,
      maxChars: 2048,
      redact,
    });
    log.warn("GitHub rejected the Atlas sync request", {
      method,
      endpoint,
      status: response.status,
      githubRequestId: requestId && redact(requestId),
      details,
    });
    throw new Error(`GitHub rejected the Atlas sync request (HTTP ${response.status}).`);
  }
  return asNullableRecord(await response.json());
}

function isRunId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function readLatestRun(token: string, event?: "push" | "workflow_dispatch") {
  const data = await github(token, event ? `${latestRun}&event=${event}` : latestRun);
  if (!Array.isArray(data?.workflow_runs)) {
    throw new Error("GitHub returned an invalid Atlas sync run list.");
  }
  return asNullableRecord(data.workflow_runs[0]);
}

async function readLatestPublication(token: string) {
  const latest = await readLatestRun(token);
  if (latest?.event !== "pull_request") {
    return latest;
  }
  const [push, dispatch] = await Promise.all([
    readLatestRun(token, "push"),
    readLatestRun(token, "workflow_dispatch"),
  ]);
  return Number(push?.run_number ?? 0) > Number(dispatch?.run_number ?? 0) ? push : dispatch;
}

function runUrl(id: number) {
  return `https://github.com/${repository}/actions/runs/${id}`;
}

async function readRunResult(token: string, run: Record<string, unknown>) {
  if (!isRunId(run.id) || typeof run.status !== "string") {
    throw new Error("GitHub returned invalid Atlas sync run details.");
  }
  const url = runUrl(run.id);
  const version =
    typeof run.display_title === "string"
      ? /^Atlas sync (\d+\.\d+\.\d+)$/.exec(run.display_title)?.[1]
      : undefined;
  if (run.status !== "completed") {
    return { id: run.id, state: "running", runUrl: url, version };
  }
  const data = await github(token, `/actions/runs/${run.id}/jobs?filter=latest`);
  if (!Array.isArray(data?.jobs)) {
    throw new Error("GitHub returned invalid Atlas sync job details.");
  }
  const jobs = data.jobs.map(asNullableRecord);
  const prepare = jobs.find((job) => job?.name === "Prepare pull request");
  const verify = jobs.find((job) => job?.name === "Verify candidate");
  const build = jobs.find((job) => job?.name === "Build Linux ARM64 artifact");
  const publish = jobs.find((job) => job?.name === "Publish Linux ARM64 artifact");
  const conflict =
    Array.isArray(prepare?.steps) &&
    prepare.steps.some((step: unknown) => {
      const record = asNullableRecord(step);
      return record?.name === "Report merge conflict" && record.conclusion === "failure";
    });
  let state = "failed";
  if (conflict) {
    state = "conflict";
  } else if (verify?.conclusion === "failure" || verify?.conclusion === "timed_out") {
    state = "testsFailed";
  } else if (build?.conclusion === "failure" || build?.conclusion === "timed_out") {
    state = "buildFailed";
  } else if (publish?.conclusion === "failure" || publish?.conclusion === "timed_out") {
    state = "publishFailed";
  } else if (run.conclusion === "success" && publish?.conclusion === "success") {
    const packaging =
      run.event === "push" ||
      (typeof run.head_sha === "string" && run.display_title === `Atlas ARM64 ${run.head_sha}`);
    const sha = packaging
      ? run.head_sha
      : asNullableRecord((await github(token, "/git/ref/heads/main"))?.object)?.sha;
    if (typeof sha !== "string") {
      throw new Error("GitHub returned an invalid Atlas main commit.");
    }
    const release = await readAtlasArm64Release(sha, AbortSignal.timeout(15_000), token);
    if (release && packaging) {
      // A packaging run carries a commit, not an upstream version. Resolve the
      // package version from the same immutable revision as the verified asset.
      const manifest = await github(token, `/contents/package.json?ref=${sha}`);
      if (manifest?.encoding !== "base64" || typeof manifest.content !== "string") {
        throw new Error("GitHub returned an invalid Atlas package manifest.");
      }
      const pkg = asNullableRecord(JSON.parse(Buffer.from(manifest.content, "base64").toString()));
      if (typeof pkg?.version !== "string") {
        throw new Error("The Atlas package manifest has no version.");
      }
      return { id: run.id, state: "published", runUrl: url, version: pkg.version, sha };
    }
    return release
      ? { id: run.id, state: "published", runUrl: url, version, sha }
      : { id: run.id, state: "unpublished", runUrl: url, version };
  } else if (run.conclusion === "success" && !publish) {
    state = "unpublished";
  }
  return { id: run.id, state, runUrl: url, version };
}

export const atlasSyncHandlers: GatewayRequestHandlers = {
  "update.atlasSync.status": async ({ params, respond }) => {
    const runId = params.runId;
    if (runId !== undefined && !isRunId(runId)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Invalid workflow run ID."));
      return;
    }
    try {
      const token = await readAtlasToken();
      if (!token) {
        respond(true, { configured: false }, undefined);
        return;
      }
      const run = runId
        ? await github(token, `/actions/runs/${runId}`)
        : await readLatestPublication(token);
      if (runId && run?.path !== ".github/workflows/atlas-sync-stable.yml") {
        throw new Error("The selected GitHub run is not an Atlas sync.");
      }
      respond(true, { configured: true, run: run && (await readRunResult(token, run)) }, undefined);
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, (error as Error).message));
    }
  },
  "update.atlasSync.start": async (request) => {
    const { params, respond } = request;
    const schedule = getUpdateSchedule();
    const release = schedule?.officialRelease;
    const version = params.version;
    const canPublish =
      release?.status === "pending-sync" ||
      (release?.status === "current" && schedule?.install?.git?.status === "behind");
    if (request.context.getRuntimeConfig().update?.auto?.enabled) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Turn off automatic updates to install this sync manually.",
        ),
      );
      return;
    }
    if (
      !schedule?.atlasSource ||
      !canPublish ||
      version !== release?.latestVersion ||
      typeof version !== "string" ||
      !/^\d+\.\d+\.\d+$/.test(version)
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Refresh the official stable release before syncing.",
        ),
      );
      return;
    }
    if (dispatching) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "An Atlas sync request is already being started."),
      );
      return;
    }
    dispatching = true;
    try {
      const token = await readAtlasToken();
      if (!token) {
        throw new Error(`Set ${atlasTokenFile} on the Gateway to connect Atlas to GitHub Actions.`);
      }
      const recent = await readLatestRun(token, "workflow_dispatch");
      if (
        recent?.display_title === `Atlas sync ${version}` &&
        isRunId(recent.id) &&
        recent.status !== "completed"
      ) {
        respond(true, await readRunResult(token, recent), undefined);
        return;
      }
      readGatewayRequestMutationAuthority(request).assertCurrent();
      const data = await github(token, `${workflow}/dispatches`, {
        ref: "main",
        inputs: { version },
      });
      if (!isRunId(data?.workflow_run_id)) {
        throw new Error(
          "GitHub did not return an Atlas sync run ID. Check Actions before trying again.",
        );
      }
      respond(
        true,
        {
          id: data.workflow_run_id,
          state: "running",
          runUrl: runUrl(data.workflow_run_id),
          version,
        },
        undefined,
      );
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, (error as Error).message));
    } finally {
      dispatching = false;
    }
  },
};
