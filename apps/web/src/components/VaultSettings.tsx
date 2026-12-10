import React, { useState } from "react";
import { apiFetch, operatorHeaders } from "../lib/api";
import { rememberSessionMnemonic, saveLocalKey } from "../lib/merchant-key-store";

type Vault = {
  custody?: string;
  custodyLabel?: string;
  xOnlyKey?: string;
  keyAddress?: string;
  vaultAddress?: string | null;
} | null;

const CHECKS = [3, 12, 21];

export function VaultSettings({
  vault,
  busy,
  onBusy,
  onError,
  onConnected,
}: {
  vault: Vault;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onError: (message: string) => void;
  onConnected: () => void;
}) {
  const [pasted, setPasted] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [xOnly, setXOnly] = useState("");
  const [checks, setChecks] = useState<Record<number, string>>({});
  const [wrote, setWrote] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [saveCopy, setSaveCopy] = useState(false);

  const connect = async (xOnlyKey: string) => {
    onBusy(true);
    onError("");
    try {
      await apiFetch("/api/tachi/merchant-vault/connect", {
        method: "POST",
        headers: operatorHeaders(),
        body: JSON.stringify({ xOnlyKey }),
      });
      setPasted("");
      setWords(null);
      onConnected();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      onBusy(false);
    }
  };

  const createOnDevice = () => {
    onError("");
    void (async () => {
      const { createDeviceKey } = await import("../lib/merchant-signer");
      const created = createDeviceKey();
      setWords(created.mnemonic.split(" "));
      setXOnly(created.xOnlyKey);
      setChecks({});
      setWrote(false);
      setPassphrase("");
      setSaveCopy(false);
      rememberSessionMnemonic(created.xOnlyKey, created.mnemonic);
    })().catch((cause) => onError(cause instanceof Error ? cause.message : String(cause)));
  };

  const confirmWords = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!words) return;
    const mismatch = CHECKS.some((index) => (checks[index] ?? "").trim().toLowerCase() !== words[index - 1]);
    if (!wrote || mismatch) {
      onError("Check the words you wrote down, then confirm.");
      return;
    }
    if (saveCopy) {
      try {
        await saveLocalKey(xOnly, words.join(" "), passphrase);
      } catch (cause) {
        onError(cause instanceof Error ? cause.message : String(cause));
        return;
      }
    }
    await connect(xOnly);
  };

  const useDemo = () => {
    onBusy(true);
    onError("");
    apiFetch("/api/tachi/merchant-vault", { method: "POST", headers: operatorHeaders(), body: "{}" })
      .then(() => onConnected())
      .catch((cause) => onError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => onBusy(false));
  };

  return (
    <div className="mc-vault">
      <h3>Your key</h3>
      {vault?.custodyLabel && (
        <p><span className={vault.custody === "merchant" ? "mc-pill mc-pill-hold" : "mc-pill mc-pill-demo"}>{vault.custodyLabel}</span></p>
      )}
      {vault?.custody === "merchant" && vault.xOnlyKey && (
        <p className="mc-muted"><code>{vault.xOnlyKey}</code></p>
      )}
      {vault?.custody === "server" && vault.vaultAddress && (
        <p className="mc-muted">Vault <code>{vault.vaultAddress}</code></p>
      )}
      {!vault && <p className="mc-muted">No key yet. Paste one, or create it on this device.</p>}

      {!words && (
        <>
          <form className="mc-form" onSubmit={(event) => { event.preventDefault(); void connect(pasted.trim()); }}>
            <label>Public key
              <input value={pasted} onChange={(event) => setPasted(event.target.value)} placeholder="64 hex characters" autoComplete="off" spellCheck={false} />
            </label>
            <button type="submit" className="mc-primary" disabled={busy || pasted.trim().length === 0}>Connect key</button>
          </form>
          <button type="button" className="mc-secondary" disabled={busy} onClick={createOnDevice}>Create a vault on this device</button>
          <p className="mc-muted">The words are made here and are not sent. Write them down. A saved copy stays in this browser, locked with a passphrase, and is gone if you clear site data.</p>
        </>
      )}

      {words && (
        <form className="mc-form" onSubmit={(event) => { void confirmWords(event); }}>
          <p className="mc-muted">Write these words down. They are shown once.</p>
          <ol className="mc-words">
            {words.map((word, index) => <li key={index}><span>{index + 1}</span> {word}</li>)}
          </ol>
          {CHECKS.map((index) => (
            <label key={index}>Word {index}
              <input value={checks[index] ?? ""} autoComplete="off" onChange={(event) => setChecks({ ...checks, [index]: event.target.value })} />
            </label>
          ))}
          <label className="mc-check">
            <input type="checkbox" checked={wrote} onChange={(event) => setWrote(event.target.checked)} />
            <span>I wrote these words down</span>
          </label>
          <label className="mc-check">
            <input type="checkbox" checked={saveCopy} onChange={(event) => setSaveCopy(event.target.checked)} />
            <span>Save a locked copy in this browser</span>
          </label>
          {saveCopy && (
            <label>Passphrase
              <input type="password" value={passphrase} autoComplete="new-password" onChange={(event) => setPassphrase(event.target.value)} />
            </label>
          )}
          <div className="mc-actions">
            <button type="submit" className="mc-primary" disabled={busy}>Use this key</button>
            <button type="button" className="mc-text" onClick={() => setWords(null)}>Cancel</button>
          </div>
        </form>
      )}

      <h3>Demo vault</h3>
      <p className="mc-muted">Demo vault (SatsLoom holds keys, signet only). Pay-to-vault uses this, because registering a deposit needs the key.</p>
      <button type="button" className="mc-secondary" disabled={busy} onClick={useDemo}>Use demo vault</button>
    </div>
  );
}
