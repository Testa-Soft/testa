export interface GenericWebhookEvent {
  readonly source: 'generic';
  readonly payload: Record<string, unknown>;
  readonly headers: Readonly<Record<string, string>>;
}

export function parseGenericWebhook(
  headers: Record<string, string>,
  body: string,
): GenericWebhookEvent {
  const payload = JSON.parse(body) as Record<string, unknown>;

  return {
    source: 'generic',
    payload,
    headers,
  };
}
