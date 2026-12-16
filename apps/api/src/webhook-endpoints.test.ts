import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { resetAccounts } from "./accounts.ts";
import { resetCommerce } from "./commerce.ts";
import { setWebhookPoster } from "./webhook-poster.ts";
import { webhookSignaturesMatch } from "./webhook-sign.ts";
import {
  isPublicIp,
  postWebhookTarget,
  resolvePublicAddresses,
  validatedEndpointUrl,
} from "./webhook-target.ts";

/**
 * Webhook self-serve: merchant endpoints with per-endpoint signing
 * secrets, console-only management, store scoping, SSRF defences, test
 * deliveries through the durable outbox, and the legacy env-gated path
 * still working alongside.
 */

const PASSWORD = "correct horse battery";
let dir: string;
let receiver: Server | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "satsloom-webhooks-"));
  resetAccounts();
  resetCommerce();
  setWebhookPoster(null);
});

afterEach(async () => {
  resetAccounts();
  resetCommerce();
  setWebhookPoster(null);
  if (receiver) {
    await new Promise<void>((resolve) => receiver!.close(() => resolve()));
    receiver = null;
  }
  for (const name of [
    "SATSLOOM_WEBHOOK_ALLOWED_ORIGINS",
    "SATSLOOM_WEBHOOK_SECRET",
    "SATSLOOM_WEBHOOK_ENCRYPTION_KEY",
    "SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST",
    "SATSLOOM_WEBHOOK_TIMEOUT_MS",
    "SATSLOOM_COMMERCE_FILE",
  ]) {
    delete process.env[name];
  }
  rmSync(dir, { recursive: true, force: true });
});

type Merchant = { store: { id: string }; headers: { authorization: string } };

async function register(email: string, storeName: string): Promise<Merchant> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: PASSWORD, storeName },
  });
  expect(response.statusCode).toBe(201);
  const data = response.json().data;
  return { store: data.store, headers: { authorization: `Bearer ${data.sessionToken}` } };
}

async function createEndpoint(merchant: Merchant, url = "https://hooks.example.com/satsloom") {
  const response = await app.inject({
    method: "POST",
    url: "/api/webhook-endpoints",
    headers: merchant.headers,
    payload: { url, description: "Shop backend" },
  });
  expect(response.statusCode).toBe(201);
  return response.json().data as { id: string; url: string; secret: string; secretPrefix: string; enabled: boolean };
}

describe("webhook endpoint CRUD", () => {
  it("creates with a secret shown once, lists without it, edits, disables, rotates, deletes", async () => {
    const a = await register("crud-a@example.com", "CRUD A");
    const created = await createEndpoint(a);
    expect(created.secret).toMatch(/^whsec_/);
    expect(created.enabled).toBe(true);

    const list = await app.inject({ method: "GET", url: "/api/webhook-endpoints", headers: a.headers });
    expect(list.statusCode).toBe(200);
    expect(list.json().data.endpoints).toHaveLength(1);
    expect(JSON.stringify(list.json())).not.toContain(created.secret);
    expect(list.json().data.endpoints[0].secretPrefix).toBe(created.secret.slice(0, 12));

    const edited = await app.inject({
      method: "PATCH",
      url: `/api/webhook-endpoints/${created.id}`,
      headers: a.headers,
      payload: { url: "https://hooks.example.com/other", description: "Renamed", enabled: false },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().data).toMatchObject({ url: "https://hooks.example.com/other", description: "Renamed", enabled: false });
    expect(JSON.stringify(edited.json())).not.toContain(created.secret);

    const rotated = await app.inject({
      method: "POST",
      url: `/api/webhook-endpoints/${created.id}/rotate-secret`,
      headers: a.headers,
      payload: {},
    });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().data.secret).toMatch(/^whsec_/);
    expect(rotated.json().data.secret).not.toBe(created.secret);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/webhook-endpoints/${created.id}`,
      headers: a.headers,
    });
    expect(deleted.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: "/api/webhook-endpoints", headers: a.headers });
    expect(after.json().data.endpoints).toEqual([]);
  });

  it("scopes endpoints to their store: cross-store access is 404", async () => {
    const a = await register("scope-a@example.com", "Scope A");
    const b = await register("scope-b@example.com", "Scope B");
    const created = await createEndpoint(a);

    const listB = await app.inject({ method: "GET", url: "/api/webhook-endpoints", headers: b.headers });
    expect(listB.json().data.endpoints).toEqual([]);
    for (const attempt of [
      { method: "PATCH" as const, url: `/api/webhook-endpoints/${created.id}`, payload: { enabled: false } },
      { method: "DELETE" as const, url: `/api/webhook-endpoints/${created.id}` },
      { method: "POST" as const, url: `/api/webhook-endpoints/${created.id}/rotate-secret`, payload: {} },
      { method: "POST" as const, url: `/api/webhook-endpoints/${created.id}/test`, payload: {} },
    ]) {
      const response = await app.inject({ ...attempt, headers: b.headers });
      expect(response.statusCode, attempt.url).toBe(404);
    }
    // A's endpoint is untouched.
    const listA = await app.inject({ method: "GET", url: "/api/webhook-endpoints", headers: a.headers });
    expect(listA.json().data.endpoints[0]).toMatchObject({ id: created.id, enabled: true });
  });

  it("denies endpoint management to store API keys, even webhooks:manage", async () => {
    const a = await register("keys-a@example.com", "Keys A");
    const key = await app.inject({
      method: "POST",
      url: "/api/keys",
      headers: a.headers,
      payload: { label: "Hooks key", scopes: ["webhooks:manage"] },
    });
    const keyHeaders = { authorization: `Bearer ${key.json().data.secret}` };
    const created = await createEndpoint(a);

    for (const attempt of [
      { method: "GET" as const, url: "/api/webhook-endpoints" },
      { method: "POST" as const, url: "/api/webhook-endpoints", payload: { url: "https://hooks.example.com/x" } },
      { method: "PATCH" as const, url: `/api/webhook-endpoints/${created.id}`, payload: { enabled: false } },
      { method: "DELETE" as const, url: `/api/webhook-endpoints/${created.id}` },
      { method: "POST" as const, url: `/api/webhook-endpoints/${created.id}/rotate-secret`, payload: {} },
      { method: "POST" as const, url: `/api/webhook-endpoints/${created.id}/test`, payload: {} },
    ]) {
      const response = await app.inject({ ...attempt, headers: keyHeaders });
      expect(response.statusCode, attempt.url).toBe(403);
    }
    // The key keeps its documented lane: delivery log reads.
    const log = await app.inject({ method: "GET", url: "/api/webhooks", headers: keyHeaders });
    expect(log.statusCode).toBe(200);
  });

  it("stores the secret encrypted at rest when a key is configured", async () => {
    process.env.SATSLOOM_WEBHOOK_ENCRYPTION_KEY = "test-encryption-key-material-0123456789";
    process.env.SATSLOOM_COMMERCE_FILE = join(dir, "commerce.json");
    const a = await register("enc-a@example.com", "Enc A");
    const created = await createEndpoint(a);
    const file = readFileSync(join(dir, "commerce.json"), "utf8");
    expect(file).not.toContain(created.secret);
    expect(file).toContain("enc:v1:");
  });
});

describe("webhook SSRF defences", () => {
  it("refuses non-public and non-https endpoint URLs at creation", async () => {
    const a = await register("ssrf-a@example.com", "SSRF A");
    const blocked = [
      "http://hooks.example.com/hook",
      "https://127.0.0.1/hook",
      "https://[::1]/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/hook",
      "https://192.168.1.10/hook",
      "https://172.16.0.9/hook",
      "https://8.8.8.8/hook",
      "https://localhost/hook",
      "https://hooks.local/hook",
      "https://metadata.google.internal/hook",
      "https://intranet/hook",
      "https://user:pass@hooks.example.com/hook",
      "https://hooks.example.com/hook?token=abc",
      "https://hooks.example.com/hook#frag",
      "ftp://hooks.example.com/hook",
      "not a url",
    ];
    for (const url of blocked) {
      const response = await app.inject({
        method: "POST",
        url: "/api/webhook-endpoints",
        headers: a.headers,
        payload: { url },
      });
      expect(response.statusCode, url).toBe(400);
    }
    const list = await app.inject({ method: "GET", url: "/api/webhook-endpoints", headers: a.headers });
    expect(list.json().data.endpoints).toEqual([]);
  });

  it("classifies public vs non-public addresses, IPv4 and IPv6", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
    for (const ip of [
      "127.0.0.1", "10.1.2.3", "172.31.255.255", "192.168.0.1", "169.254.169.254",
      "100.64.0.1", "0.0.0.0", "224.0.0.1", "240.0.0.1", "255.255.255.255",
      "192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1",
      "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
      "2001:db8::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe",
      "100::1", "5f00::1",
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
    expect(isPublicIp("hooks.example.com")).toBe(false);
  });

  it("refuses a hostname that resolves to any non-public address (rebinding shape)", async () => {
    await expect(
      resolvePublicAddresses("hooks.example.com", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ]),
    ).rejects.toThrow(/public addresses/);
    await expect(
      resolvePublicAddresses("hooks.example.com", async () => [{ address: "::1", family: 6 }]),
    ).rejects.toThrow(/public addresses/);
    const ok = await resolvePublicAddresses("hooks.example.com", async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
    expect(ok).toHaveLength(1);
  });

  it("validates endpoint URLs syntactically", () => {
    expect(validatedEndpointUrl("https://hooks.example.com/satsloom")).toBe("https://hooks.example.com/satsloom");
    expect(validatedEndpointUrl("https://hooks.example.com:8443/satsloom")).toBe("https://hooks.example.com:8443/satsloom");
    expect(validatedEndpointUrl("http://localhost:9999/hook")).toBeNull();
    process.env.SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST = "true";
    expect(validatedEndpointUrl("http://localhost:9999/hook")).toBe("http://localhost:9999/hook");
    expect(validatedEndpointUrl("http://127.0.0.1:9999/hook")).toBe("http://127.0.0.1:9999/hook");
    // The dev exception never widens beyond this machine.
    expect(validatedEndpointUrl("http://hooks.example.com/hook")).toBeNull();
    expect(validatedEndpointUrl("http://192.168.1.10/hook")).toBeNull();
  });
});

describe("webhook delivery", () => {
  it("delivers invoice events to enabled endpoints, signed per endpoint, no env config", async () => {
    const a = await register("deliver-a@example.com", "Deliver A");
    const created = await createEndpoint(a);
    const seen: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    setWebhookPoster(async (url, body, headers) => {
      seen.push({ url, body, headers });
      return 200;
    });
    const invoice = await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: a.headers,
      payload: { amountSats: "5000", memo: "endpoint delivery" },
    });
    expect(invoice.statusCode).toBe(200);
    // Delivery attempts are fire-and-forget from publish; wait for the log.
    let row: any;
    for (let i = 0; i < 50 && !row; i += 1) {
      const logs = await app.inject({ method: "GET", url: "/api/webhooks", headers: a.headers });
      row = logs.json().data.find((entry: any) => entry.endpointId === created.id && entry.deliveryState === "delivered");
      if (!row) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(row).toBeTruthy();
    expect(row.attempts).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://hooks.example.com/satsloom");
    expect(seen[0].headers["x-satsloom-endpoint"]).toBe(created.id);
    expect(webhookSignaturesMatch(created.secret, seen[0].body, seen[0].headers["x-satsloom-signature"])).toBe(true);
    const parsed = JSON.parse(seen[0].body);
    expect(parsed.event).toBe("invoice.created");
    expect(parsed.eventId).toBe(row.eventId);
  });

  it("does not deliver to a disabled endpoint, and dead-letters queued deliveries when disabled", async () => {
    const a = await register("disabled-a@example.com", "Disabled A");
    const created = await createEndpoint(a);
    await app.inject({
      method: "PATCH",
      url: `/api/webhook-endpoints/${created.id}`,
      headers: a.headers,
      payload: { enabled: false },
    });
    let calls = 0;
    setWebhookPoster(async () => {
      calls += 1;
      return 200;
    });
    await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: a.headers,
      payload: { amountSats: "5000", memo: "no delivery" },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls).toBe(0);

    // A test delivery to a disabled endpoint dead-letters visibly instead
    // of silently queueing forever.
    const test = await app.inject({
      method: "POST",
      url: `/api/webhook-endpoints/${created.id}/test`,
      headers: a.headers,
      payload: {},
    });
    expect(test.statusCode).toBe(200);
    expect(test.json().data.deliveryState).toBe("dead");
    expect(test.json().data.error).toContain("disabled");
    expect(calls).toBe(0);
  });

  it("sends a signed test delivery to a local receiver fixture", async () => {
    process.env.SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST = "true";
    const received: Array<{ body: string; headers: Record<string, string | string[] | undefined> }> = [];
    receiver = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        received.push({ body: Buffer.concat(chunks).toString("utf8"), headers: request.headers });
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
      });
    });
    await new Promise<void>((resolve) => receiver!.listen(0, "127.0.0.1", resolve));
    const port = (receiver.address() as { port: number }).port;

    const a = await register("local-a@example.com", "Local A");
    const created = await createEndpoint(a, `http://localhost:${port}/hook`);
    const test = await app.inject({
      method: "POST",
      url: `/api/webhook-endpoints/${created.id}/test`,
      headers: a.headers,
      payload: {},
    });
    expect(test.statusCode).toBe(200);
    expect(test.json().data).toMatchObject({ event: "webhook.test", deliveryState: "delivered", status: 200, attempts: 1 });
    expect(received).toHaveLength(1);
    const parsed = JSON.parse(received[0].body);
    expect(parsed.event).toBe("webhook.test");
    expect(parsed.data.test).toBe(true);
    expect(
      webhookSignaturesMatch(created.secret, received[0].body, received[0].headers["x-satsloom-signature"] as string),
    ).toBe(true);
  });

  it("never follows redirects and caps the response read", async () => {
    process.env.SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST = "true";
    let internalHits = 0;
    receiver = createServer((request, response) => {
      if (request.url === "/internal") {
        internalHits += 1;
        response.writeHead(200).end("secret");
        return;
      }
      if (request.url === "/big") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("x".repeat(1024 * 1024));
        return;
      }
      response.writeHead(302, { location: "/internal" }).end();
    });
    await new Promise<void>((resolve) => receiver!.listen(0, "127.0.0.1", resolve));
    const port = (receiver.address() as { port: number }).port;

    const status = await postWebhookTarget(`http://localhost:${port}/hook`, "{}", {});
    expect(status).toBe(302);
    expect(internalHits).toBe(0);
    const big = await postWebhookTarget(`http://localhost:${port}/big`, "{}", {});
    expect(big).toBe(200);
  });

  it("times out a hanging receiver", async () => {
    process.env.SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST = "true";
    process.env.SATSLOOM_WEBHOOK_TIMEOUT_MS = "200";
    receiver = createServer(() => {
      // Never answer.
    });
    await new Promise<void>((resolve) => receiver!.listen(0, "127.0.0.1", resolve));
    const port = (receiver.address() as { port: number }).port;
    await expect(postWebhookTarget(`http://localhost:${port}/hook`, "{}", {})).rejects.toThrow(/timed out/);
  });

  it("keeps the legacy env-gated store URL working, without double-delivering a migrated URL", async () => {
    process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS = "https://hooks.example";
    process.env.SATSLOOM_WEBHOOK_SECRET = "legacy-global-secret";
    const a = await register("legacy-a@example.com", "Legacy A");
    const settings = await app.inject({
      method: "POST",
      url: "/api/store/settings",
      headers: a.headers,
      payload: { webhookUrl: "https://hooks.example/hook" },
    });
    expect(settings.statusCode).toBe(200);

    const seen: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    setWebhookPoster(async (url, body, headers) => {
      seen.push({ url, body, headers });
      return 200;
    });
    await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: a.headers,
      payload: { amountSats: "5000", memo: "legacy delivery" },
    });
    for (let i = 0; i < 50 && seen.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(seen).toHaveLength(1);
    expect(webhookSignaturesMatch("legacy-global-secret", seen[0].body, seen[0].headers["x-satsloom-signature"])).toBe(true);

    // Migrate the same URL to an endpoint: one delivery, endpoint-signed.
    const created = await createEndpoint(a, "https://hooks.example/hook");
    seen.length = 0;
    await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: a.headers,
      payload: { amountSats: "5000", memo: "migrated delivery" },
    });
    for (let i = 0; i < 50 && seen.length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
    expect(webhookSignaturesMatch(created.secret, seen[0].body, seen[0].headers["x-satsloom-signature"])).toBe(true);
  });

  it("redelivers an endpoint delivery to the same endpoint, and refuses after delete", async () => {
    const a = await register("retry-a@example.com", "Retry A");
    const created = await createEndpoint(a);
    let calls = 0;
    setWebhookPoster(async () => {
      calls += 1;
      return calls === 1 ? 500 : 200;
    });
    const test = await app.inject({
      method: "POST",
      url: `/api/webhook-endpoints/${created.id}/test`,
      headers: a.headers,
      payload: {},
    });
    expect(test.json().data.deliveryState).toBe("pending");
    expect(test.json().data.error).toContain("500");

    const again = await app.inject({
      method: "POST",
      url: `/api/webhooks/${test.json().data.id}/redeliver`,
      headers: a.headers,
      payload: {},
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ endpointId: created.id, deliveryState: "delivered" });

    await app.inject({ method: "DELETE", url: `/api/webhook-endpoints/${created.id}`, headers: a.headers });
    const refused = await app.inject({
      method: "POST",
      url: `/api/webhooks/${again.json().data.id}/redeliver`,
      headers: a.headers,
      payload: {},
    });
    expect(refused.statusCode).toBe(404);
  });
});
