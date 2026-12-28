/**
 * An unreadable state file must stop a production boot. Starting empty would
 * be mirrored to Postgres and overwrite the only good copy. Local and test
 * runs keep the convenient start-empty behaviour.
 */
export function refuseCorruptStateInProduction(name: string, error: unknown): void {
  if (process.env.NODE_ENV !== "production") return;
  const detail = error instanceof Error ? error.message : String(error);
  throw new Error(`Refusing to start: the saved ${name} state is unreadable (${detail}). Restore it before restarting.`);
}
