// A clock and one GitHub API request only. All business work stays in Actions.
export interface TriggerEnv { GITHUB_DISPATCH_TOKEN?: string; DISPATCH_ENABLED: string }
export type TriggerTask = "sync" | "probe";
const REPOSITORY = "Rituxi/CF-DNSPod-Sync";
export const CLOCK_CRONS = { sync: "3,33 * * * *", probe: "10,25,40,55 * * * *" } as const;
export async function requestDispatch(token: string, task: TriggerTask, inputs: Record<string, string | boolean>, fetcher: typeof fetch = fetch) {
  if (!["sync", "probe"].includes(task)) throw new Error("Unsupported trigger task");
  const response = await fetcher(`https://api.github.com/repos/${REPOSITORY}/actions/workflows/${task}.yml/dispatches`, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json",
      "x-github-api-version": "2026-03-10", "user-agent": "cf-dnspod-actions-trigger/1.0" },
    body: JSON.stringify({ ref: "main", inputs }),
  }).catch(error => {
    const reason = error?.name === "TimeoutError" ? "timeout" : "network error";
    throw new Error(`GitHub workflow dispatch ${reason}; acceptance unknown, no automatic retry`);
  });
  if (response.status !== 200) {
    const requestId = response.headers.get("x-github-request-id");
    await response.body?.cancel();
    throw new Error(`GitHub workflow dispatch HTTP ${response.status}${requestId ? ` (request ${requestId})` : ""}; no automatic retry`);
  }
  const result = await response.json().catch(() => null) as { workflow_run_id?: number; html_url?: string } | null;
  if (!result || !Number.isSafeInteger(result.workflow_run_id) || result.workflow_run_id! <= 0 ||
    result.html_url !== `https://github.com/${REPOSITORY}/actions/runs/${result.workflow_run_id}`) {
    throw new Error("GitHub accepted a dispatch but its run identity was not verified; no automatic retry");
  }
  return { runId: result.workflow_run_id, runUrl: result.html_url };
}
export async function dispatchTask(env: TriggerEnv, task: TriggerTask, scheduledTime: number,
  options: { frozen?: boolean; validation?: boolean; fetcher?: typeof fetch } = {}) {
  if (!["sync", "probe"].includes(task)) throw new Error("Unsupported trigger task");
  const token = env.GITHUB_DISPATCH_TOKEN?.trim();
  if (!token) throw new Error("Missing repository-scoped GitHub Actions trigger token");
  const scheduledAt = new Date(scheduledTime).toISOString();
  const inputs = { trigger_source: options.validation ? "clock-validation" : "cloudflare-cron", scheduled_at: scheduledAt,
    ...(task === "sync" ? { mode: options.frozen ? "frozen" : "apply" } : { require_frozen: !!options.frozen }) };
  const result = await requestDispatch(token, task, inputs, options.fetcher);
  return { status: "dispatched", task, scheduledAt, triggerSource: inputs.trigger_source,
    ...result, dnsWrites: false };
}
export async function onClock(event: { cron: string; scheduledTime: number }, env: TriggerEnv, fetcher?: typeof fetch) {
  if (env.DISPATCH_ENABLED !== "true") return { status: "paused", dnsWrites: false };
  // Route by the expression supplied by Cloudflare, not a timestamp that may be
  // shifted by delivery jitter or an explicitly chosen diagnostic time.
  const task = event.cron === CLOCK_CRONS.sync ? "sync" : event.cron === CLOCK_CRONS.probe ? "probe" : null;
  if (!task) return { status: "held", reason: "not-a-configured-cron", dnsWrites: false };
  return dispatchTask(env, task, event.scheduledTime, { fetcher });
}
export default {
  async scheduled(event: { cron: string; scheduledTime: number }, env: TriggerEnv): Promise<void> {
    const start = Date.now();
    try {
      console.log(JSON.stringify({ event: "actions-clock", ...await onClock(event, env) }));
    } catch (error) {
      console.error(JSON.stringify({ event: "actions-clock-failed", cron: event.cron, scheduledAt: new Date(event.scheduledTime).toISOString(),
        elapsedMs: Date.now() - start, error: error instanceof Error ? error.message : "Dispatch failed" }));
      throw error;
    }
  },
  async fetch(request: Request, env: TriggerEnv): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return Response.json({ ok: true, service: "cf-dnspod-actions-trigger", enabled: env.DISPATCH_ENABLED === "true" }, { headers: { "cache-control": "no-store" } });
    if (path !== "/dispatch" || request.method !== "POST") return new Response(null, { status: 404 });
    if (!env.GITHUB_DISPATCH_TOKEN?.trim() || request.headers.get("authorization") !== `Bearer ${env.GITHUB_DISPATCH_TOKEN.trim()}`) return new Response(null, { status: 401 });
    try {
      const body = await request.json() as { task?: TriggerTask };
      if (body.task !== "sync" && body.task !== "probe") return Response.json({ error: "Choose sync or probe" }, { status: 400 });
      // An authenticated active validation always requires the existing D1 freeze.
      const result = await dispatchTask(env, body.task, Date.now(), { frozen: true, validation: true });
      console.log(JSON.stringify({ event: "actions-clock-validation", ...result }));
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Dispatch failed";
      console.error(JSON.stringify({ event: "actions-clock-validation-failed", error: message }));
      return Response.json({ error: message, dnsWrites: false }, { status: 502 });
    }
  },
};
