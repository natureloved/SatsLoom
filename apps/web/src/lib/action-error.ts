/**
 * Plain-language version of an action failure, for inline display next to
 * the button that was tapped. Server messages are mostly readable already;
 * the admin-auth ones are not, and they are the ones a merchant hits when
 * the operator token field is empty — so name the fix, not the protocol.
 */
export function friendlyActionError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/administrative Bearer|valid administrative/i.test(message)) {
    return "Operator token needed. Paste it in the Operator token field below, tap Save, then try again.";
  }
  if (/Administrative API is disabled/i.test(message)) {
    return "This store has no operator token configured on its API yet, so key changes cannot be saved from here. Set SATSLOOM_ADMIN_TOKEN on the API, then paste that token below and tap Save.";
  }
  if (/SATSLOOM_TACHI_FUND_ENABLED/.test(message)) {
    return "The demo vault is not switched on for this store yet (SATSLOOM_TACHI_FUND_ENABLED on the API). Your own key above works without it.";
  }
  if (/timed out/i.test(message)) {
    return "That took too long, so the wait was stopped. The server may still have finished — refresh this page to check. If nothing changed, tap again; repeating this is safe and reuses the same vault.";
  }
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return "Could not reach the store API. Check your connection and try again.";
  }
  return message;
}

/**
 * Operator-token failures, named as token failures. Older API builds
 * answered a rejected operator token with "Sign in to continue." even
 * for a signed-in merchant; on operator surfaces that always means the
 * token was not accepted, so say that and name the re-copy fix.
 */
export function friendlyOperatorTokenError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/operator token was not accepted|sign in to continue|administrative Bearer|valid administrative/i.test(message)) {
    return "That operator token was not accepted. Re-copy SATSLOOM_ADMIN_TOKEN from Render Environment, paste only the token itself, and tap Save again.";
  }
  if (/operator token needed/i.test(message)) {
    return "Operator token needed. Paste SATSLOOM_ADMIN_TOKEN from Render Environment above, then tap Save.";
  }
  return friendlyActionError(cause);
}
