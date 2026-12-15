import React, { useEffect, useState } from "react";
import { apiFetch, operatorHeaders, operatorToken } from "../lib/api";
import { friendlyActionError } from "../lib/action-error";
import { rememberSessionMnemonic, saveLocalKey } from "../lib/merchant-key-store";
import { detectWallets, pickMerchantXverseKey, switchXverseToTachiSignet, walletErrorMessage, WALLET_INSTALL_URLS } from "../lib/wallet";
import { useXverseRoute } from "../lib/use-xverse-route";
import { xOnlyKeyProblem } from "../lib/xonly-key";
import { XVERSE_RECEIVE_ONLY_NOTE } from "../lib/custody-copy";

type Vault = {
  custody?: string;
  custodyLabel?: string;
  xOnlyKey?: string;
  keyAddress?: string;
  vaultAddress?: string | null;
} | null;

const CHECKS = [3, 12, 21];

/* The free-tier API sleeps when idle and can take about a minute to wake;
   a fresh demo vault also waits on the Tachi daemon (30s-bounded calls).
   Bound the wait well past both, and say so once it stops looking instant —
   an unexplained spinner reads as a hang. */
const VAULT_ACTION_TIMEOUT_MS = 120_000;
const SLOW_HINT_AFTER_MS = 8_000;

/* Feedback renders next to the button that was tapped (spot), never only in
   the page-top banner: on a phone that banner is a full screen above the
   form, so a failure there reads as the button doing nothing. */
type Spot = "paste" | "words" | "demo" | "xverse";

export type VaultSection = "xverse" | "key" | "demo";

export function VaultSettings({
  vault,
  busy,
  onBusy,
  onError,
  onConnected,
  sections = ["xverse", "key", "demo"],
  hideTokenHint = false,
}: {
  vault: Vault;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onError: (message: string) => void;
  onConnected: () => void;
  /** Entry choice renders one path at a time; Settings shows all three. */
  sections?: VaultSection[];
  /** Entry surface explains the operator token itself, above the panel. */
  hideTokenHint?: boolean;
}) {
  const [pasted, setPasted] = useState("");
  const [words, setWords] = useState<string[] | null>(null);
  const [xOnly, setXOnly] = useState("");
  const [checks, setChecks] = useState<Record<number, string>>({});
  const [wrote, setWrote] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [saveCopy, setSaveCopy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [spot, setSpot] = useState<Spot>("paste");
  const [phase, setPhase] = useState("");
  const [slow, setSlow] = useState(false);
  /* Provider injected (extension / Xverse in-app browser) connects in
     place; a phone browser without one hands off to the Xverse app,
     which reopens this page in its own browser where the provider
     exists; desktop without one keeps install guidance. */
  const xverseRoute = useXverseRoute();

  useEffect(() => {
    setSlow(false);
    if (!phase) return;
    const timer = setTimeout(() => setSlow(true), SLOW_HINT_AFTER_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  const [showOwnKey, setShowOwnKey] = useState(false);

  /* Once a vault is connected (demo or own key), the paste form is an
     optional switch, not a required next step: collapse it so the state
     reads as done. */
  const connected = Boolean(vault?.custody);
  const demoActive = vault?.custody === "server";
  const ownKeyFormOpen = !connected || showOwnKey || Boolean(words);

  const fail = (at: Spot, cause: unknown) => {
    setSpot(at);
    setNotice("");
    setError(friendlyActionError(cause));
    onError("");
  };

  const succeed = (at: Spot, message: string) => {
    setSpot(at);
    setError("");
    setNotice(message);
    onError("");
  };

  const feedback = (at: Spot) => (
    <>
      {spot === at && error && <p className="mc-error" role="alert">{error}</p>}
      {spot === at && notice && <p className="mc-notice" role="status">{notice}</p>}
      {spot === at && phase && slow && (
        <p className="mc-muted" role="status">
          Still working. If the store server was asleep, waking it can take about a minute. Keep this tab open.
        </p>
      )}
    </>
  );

  const connect = async (xOnlyKey: string, at: Spot, doneMessage = "Key connected. Settled invoices now land in this vault.") => {
    const problem = xOnlyKeyProblem(xOnlyKey);
    if (problem) {
      fail(at, new Error(problem));
      return;
    }
    setSpot(at);
    onBusy(true);
    setPhase("Connecting…");
    setError("");
    setNotice("");
    try {
      await apiFetch("/api/tachi/merchant-vault/connect", {
        method: "POST",
        headers: operatorHeaders(),
        body: JSON.stringify({ xOnlyKey }),
        timeoutMs: VAULT_ACTION_TIMEOUT_MS,
      });
      setPasted("");
      setWords(null);
      setShowOwnKey(false);
      /* The words form unmounts on success, so its notice lands on the
         paste spot, which is what remains on screen. */
      succeed(at === "words" ? "paste" : at, doneMessage);
      onConnected();
    } catch (cause) {
      fail(at, cause);
    } finally {
      setPhase("");
      onBusy(false);
    }
  };

  const createOnDevice = () => {
    setError("");
    setNotice("");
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
    })().catch((cause) => fail("paste", cause));
  };

  const confirmWords = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!words) return;
    if (!wrote) {
      fail("words", new Error("Tick “I wrote these words down” first — the written copy is the only backup."));
      return;
    }
    const wrong = CHECKS.filter((index) => (checks[index] ?? "").trim().toLowerCase() !== words[index - 1]);
    if (wrong.length > 0) {
      fail("words", new Error(
        wrong.length === 1
          ? `Word ${wrong[0]} does not match the list above. Check it and try again.`
          : `Words ${wrong.join(", ")} do not match the list above. Check them and try again.`,
      ));
      return;
    }
    if (saveCopy && passphrase.length < 8) {
      fail("words", new Error("Use a passphrase of at least 8 characters, or untick “Save a locked copy in this browser”."));
      return;
    }
    if (saveCopy) {
      onBusy(true);
      setPhase("Saving locked copy…");
      try {
        await saveLocalKey(xOnly, words.join(" "), passphrase);
      } catch (cause) {
        fail("words", cause);
        setPhase("");
        onBusy(false);
        return;
      }
      setPhase("");
      onBusy(false);
    }
    await connect(xOnly, "words");
  };

  /* Merchant wallet entry: Xverse is asked to add/switch to Tachi signet
     first (refusal aborts — nothing registers on the wrong chain), then
     its Taproot account key registers as the merchant receiving key
     through the same connect path as a pasted vault key. Keys never
     leave the wallet; only the public key is sent. */
  const connectXverse = async () => {
    setSpot("xverse");
    setError("");
    setNotice("");
    if (!detectWallets(window).xverse) {
      fail("xverse", new Error("Xverse was not detected in this browser. Install Xverse, or open this page in the Xverse app browser, then try again."));
      return;
    }
    onBusy(true);
    setPhase("Opening Xverse…");
    try {
      const satsConnect = await import("sats-connect");
      await switchXverseToTachiSignet((method, params) =>
        satsConnect.request(method, { ...params, type: satsConnect.BitcoinNetworkType.Signet }),
      );
      setPhase("Waiting for Xverse…");
      const response = await satsConnect.request("getAccounts", {
        purposes: [satsConnect.AddressPurpose.Ordinals, satsConnect.AddressPurpose.Payment],
        message: "SatsLoom wants your Tachi signet Taproot key so settled invoices land in your wallet.",
      });
      if (response.status === "error") throw new Error(response.error.message);
      const picked = pickMerchantXverseKey(response.result);
      if (!picked) {
        throw new Error("Xverse did not return a Tachi signet Taproot key (expected a tb1p… account). Check the wallet is on Tachi signet and reconnect.");
      }
      setPhase("");
      onBusy(false);
      await connect(picked.xOnlyKey, "xverse", "Xverse connected. Settled invoices now land in your wallet key.");
    } catch (cause) {
      fail("xverse", new Error(walletErrorMessage(cause)));
    } finally {
      setPhase("");
      onBusy(false);
    }
  };

  const useDemo = () => {
    setSpot("demo");
    onBusy(true);
    setPhase("Creating demo vault…");
    setError("");
    setNotice("");
    apiFetch("/api/tachi/merchant-vault", {
      method: "POST",
      headers: operatorHeaders(),
      body: "{}",
      timeoutMs: VAULT_ACTION_TIMEOUT_MS,
    })
      .then(() => {
        setPasted("");
        setShowOwnKey(false);
        succeed("demo", "Demo vault ready. Nothing else to connect.");
        onConnected();
      })
      .catch((cause) => fail("demo", cause))
      .finally(() => {
        setPhase("");
        onBusy(false);
      });
  };

  const showXverse = sections.includes("xverse");
  const showKey = sections.includes("key");
  const showDemo = sections.includes("demo");
  const single = sections.length === 1;

  return (
    <div className="mc-vault">
      {!single && <h3>Your key</h3>}
      {vault?.custodyLabel && (
        <p><span className={vault.custody === "merchant" ? "mc-pill mc-pill-hold" : "mc-pill mc-pill-demo"}>{vault.custodyLabel}</span></p>
      )}
      {vault?.custody === "merchant" && vault.xOnlyKey && (
        <p className="mc-muted"><code>{vault.xOnlyKey}</code></p>
      )}
      {vault?.custody === "server" && vault.vaultAddress && (
        <p className="mc-muted mc-vault-addr">
          <span>Vault</span>
          <code>{vault.vaultAddress}</code>
          <button type="button" className="inv-copy" onClick={() => navigator.clipboard.writeText(vault.vaultAddress!)}>Copy</button>
        </p>
      )}
      {!vault && !single && <p className="mc-muted">No key yet. Connect Xverse, paste a vault key, or create one on this device.</p>}
      {demoActive && (
        <p className="mc-muted">Demo vault connected — settled invoices land in this vault. Nothing else to connect; using your own key instead is optional.</p>
      )}
      {connected && !demoActive && (
        <p className="mc-muted">Your key is connected — settled invoices land in this vault. Connecting a different key is optional.</p>
      )}
      {connected && !words && !single && (
        <button type="button" className="mc-text" disabled={busy} onClick={() => setShowOwnKey(!showOwnKey)}>
          {showOwnKey ? "Hide key options" : demoActive ? "Connect your own key instead (optional)" : "Connect a different key (optional)"}
        </button>
      )}
      {!hideTokenHint && !operatorToken() && (
        <p className="mc-muted">On the live store, saving a key needs the operator token: paste it in the Operator token field and tap Save first.</p>
      )}

      {showXverse && (single || !connected || showOwnKey) && (
        <div className="mc-xverse">
          {!single && <h4>Connect Xverse wallet</h4>}
          <p className="mc-muted">
            Xverse will be asked to add and switch to Tachi signet. Settled invoices then land in
            your wallet key — keys never leave the wallet, only the public key is registered.
          </p>
          <p className="mc-muted">{XVERSE_RECEIVE_ONLY_NOTE}</p>
          {feedback("xverse")}
          {xverseRoute.route === "app" ? (
            <>
              <p className="mc-muted">
                On this phone, connecting continues inside the Xverse app: this page opens in the
                Xverse browser, where you paste the operator token again if asked, tap Connect
                Xverse, and approve the Tachi signet switch there.
              </p>
              <a
                className="mc-primary"
                href={xverseRoute.appUrl}
                onClick={(event) => {
                  /* Provider injected late: connect here instead of leaving. */
                  if (detectWallets(window).xverse) {
                    event.preventDefault();
                    void connectXverse();
                  }
                }}
              >
                Open in Xverse app
              </a>
              <p className="mc-muted">
                No Xverse app yet? <a href={WALLET_INSTALL_URLS.xverse} target="_blank" rel="noreferrer">Get Xverse</a>,
                then come back and tap Open in Xverse app.
              </p>
            </>
          ) : (
            <>
              <button type="button" className="mc-primary" disabled={busy} onClick={() => void connectXverse()}>
                {phase && spot === "xverse" ? phase : "Connect Xverse"}
              </button>
              <p className="mc-muted">
                No Xverse yet? <a href={WALLET_INSTALL_URLS.xverse} target="_blank" rel="noreferrer">Get Xverse</a>,
                or open this page in the Xverse app browser.
              </p>
            </>
          )}
        </div>
      )}

      {showKey && !words && (ownKeyFormOpen || single) && (
        <>
          <form className="mc-form" onSubmit={(event) => { event.preventDefault(); void connect(pasted.trim(), "paste"); }}>
            <label>Public key
              <input value={pasted} onChange={(event) => setPasted(event.target.value)} placeholder="64 hex characters" autoComplete="off" spellCheck={false} />
            </label>
            {feedback("paste")}
            <button type="submit" className="mc-primary" disabled={busy || pasted.trim().length === 0}>{phase && spot === "paste" ? phase : "Connect key"}</button>
          </form>
          <button type="button" className="mc-secondary" disabled={busy} onClick={createOnDevice}>Create a vault on this device</button>
          <p className="mc-muted">The words are made here and are not sent. Write them down. A saved copy stays in this browser, locked with a passphrase, and is gone if you clear site data.</p>
        </>
      )}

      {showKey && words && (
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
          {feedback("words")}
          <div className="mc-actions">
            <button type="submit" className="mc-primary" disabled={busy}>{phase || "Use this key"}</button>
            <button type="button" className="mc-text" onClick={() => setWords(null)}>Cancel</button>
          </div>
        </form>
      )}

      {showDemo && (
        <>
          {!single && <h3>Demo vault</h3>}
          <p className="mc-muted">Demo vault (SatsLoom holds keys, signet only). Pay-to-vault uses this, because registering a deposit needs the key.</p>
          {feedback("demo")}
          <button type="button" className="mc-secondary" disabled={busy || demoActive} onClick={useDemo}>{phase && spot === "demo" ? phase : demoActive ? "Demo vault active" : "Use demo vault"}</button>
        </>
      )}
    </div>
  );
}
