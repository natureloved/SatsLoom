(function () {
  var script = document.currentScript;
  var scriptApi = (script && script.getAttribute("data-api")) || "";
  var scriptCheckout = (script && script.getAttribute("data-checkout")) || (script && script.src ? new URL(script.src, window.location.href).origin : window.location.origin);

  function trimSlash(value) {
    return String(value || "").replace(/\/$/, "");
  }

  function apiBase(el) {
    return trimSlash(el.getAttribute("data-api") || scriptApi || "");
  }

  function checkoutBase(el) {
    return trimSlash(el.getAttribute("data-checkout") || scriptCheckout || window.location.origin);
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
    if (!key) {
      window.alert("Add your SatsLoom store key to this button.");
      return;
    }
    button.disabled = true;
    button.textContent = "Starting…";
    var idempotency = "pay-" + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
    fetch(apiBase(el) + "/api/pay/button", {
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
    }).then(function (response) {
      return response.json().then(function (body) {
        if (!response.ok) throw new Error((body && body.error) || "Could not start payment");
        var checkoutUrl = body && body.data && body.data.checkoutUrl;
        if (!checkoutUrl) throw new Error("Checkout link missing");
        window.location.assign(checkoutBase(el) + checkoutUrl);
      });
    }).catch(function (error) {
      button.disabled = false;
      button.textContent = previous;
      window.alert(error && error.message ? error.message : "Could not start payment");
    });
  }

  function mount() {
    var nodes = document.querySelectorAll(".satsloom-button, [data-satsloom]");
    for (var i = 0; i < nodes.length; i++) enhance(nodes[i]);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
