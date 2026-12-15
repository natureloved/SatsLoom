(function () {
  var script = document.currentScript;
  var scriptApi = (script && script.getAttribute("data-api")) || "";
  var scriptCheckout = (script && script.getAttribute("data-checkout")) || (script && script.src ? new URL(script.src, window.location.href).origin : window.location.origin);
  var STORE_KEY_PATTERN = /^sl_(?:test|live)_[A-Za-z0-9_-]{8,128}$/;

  function trimSlash(value) {
    return String(value || "").replace(/\/$/, "");
  }

  function apiBase(el) {
    return trimSlash(el.getAttribute("data-api") || scriptApi || "");
  }

  function checkoutBase(el) {
    return trimSlash(el.getAttribute("data-checkout") || scriptCheckout || window.location.origin);
  }

  function isStoreKey(value) {
    return STORE_KEY_PATTERN.test(value);
  }

  function errorElement(el, button) {
    var existing = document.querySelector("[data-satsloom-error]");
    if (existing) return existing;
    var error = document.createElement("p");
    error.setAttribute("data-satsloom-error", "");
    error.setAttribute("role", "alert");
    error.className = "satsloom-error";
    error.style.color = "#9E2B25";
    error.style.fontWeight = "600";
    error.style.margin = "10px 0 0";
    if (button.parentNode) button.parentNode.insertBefore(error, button.nextSibling);
    else el.appendChild(error);
    return error;
  }

  function showError(el, button, message) {
    var error = errorElement(el, button);
    error.textContent = message;
    error.hidden = false;
  }

  function clearError() {
    var error = document.querySelector("[data-satsloom-error]");
    if (error) {
      error.textContent = "";
      error.hidden = true;
    }
  }

  function userError(message) {
    var error = new Error(message);
    error.satsloomUserMessage = message;
    return error;
  }

  function enhance(el) {
    if (el.getAttribute("data-satsloom-ready") === "1") return;
    el.setAttribute("data-satsloom-ready", "1");
    var button = el.tagName === "BUTTON" || el.tagName === "A" ? el : document.createElement("button");
    if (button !== el) {
      button.type = "button";
      button.textContent = el.getAttribute("data-label") || "Pay with SatsLoom";
      el.appendChild(button);
    } else if (!button.textContent.trim()) {
      button.textContent = el.getAttribute("data-label") || "Pay with SatsLoom";
    }
    button.classList.add("satsloom-pay");
    button.addEventListener("click", function (event) {
      event.preventDefault();
      start(el, button);
    });
  }

  function start(el, button) {
    var key = (el.getAttribute("data-key") || "").trim();
    var previous = button.textContent;
    clearError();
    if (!key) {
      showError(el, button, "Add your SatsLoom store key first. It starts with sl_test_ or sl_live_.");
      return;
    }
    if (!isStoreKey(key)) {
      showError(
        el,
        button,
        "That does not look like a SatsLoom store key. Paste only the key itself — it starts with sl_test_ or sl_live_ — not the script snippet."
      );
      return;
    }
    button.disabled = true;
    button.textContent = "Starting…";
    var idempotency = "pay-" + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
    Promise.resolve()
      .then(function () {
        return fetch(apiBase(el) + "/api/pay/button", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + key,
            "idempotency-key": idempotency,
          },
          body: JSON.stringify({
            amount: el.getAttribute("data-amount"),
            currency: el.getAttribute("data-currency") || "sats",
            description: el.getAttribute("data-description") || "Payment",
            redirectUrl: el.getAttribute("data-redirect") || undefined,
            orderId: el.getAttribute("data-order") || undefined,
          }),
        });
      })
      .then(function (response) {
        return response.json().then(function (body) {
          if (!response.ok) throw userError((body && body.error) || "Could not start payment. Please try again.");
          var checkoutUrl = body && body.data && body.data.checkoutUrl;
          if (!checkoutUrl) throw userError("Could not start payment. Please try again.");
          window.location.assign(checkoutBase(el) + checkoutUrl);
        });
      })
      .catch(function (error) {
        button.disabled = false;
        button.textContent = previous;
        if (window.console && console.error) console.error("SatsLoom payment could not start", error);
        showError(
          el,
          button,
          error && error.satsloomUserMessage
            ? error.satsloomUserMessage
            : "Could not start payment. Check your connection and try again."
        );
      });
  }

  function mount() {
    var nodes = document.querySelectorAll(".satsloom-button, [data-satsloom]");
    for (var i = 0; i < nodes.length; i++) enhance(nodes[i]);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
