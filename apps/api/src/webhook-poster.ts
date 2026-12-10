export type WebhookPoster = (url: string, body: string, headers: Record<string, string>) => Promise<number>;

let poster: WebhookPoster | null = null;

/** Tests replace the network poster. Production leaves this unset. */
export function setWebhookPoster(next: WebhookPoster | null): void {
  poster = next;
}

export function webhookPoster(): WebhookPoster | null {
  return poster;
}
