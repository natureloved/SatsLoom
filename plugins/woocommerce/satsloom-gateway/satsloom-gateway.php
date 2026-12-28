<?php
/**
 * Plugin Name: SatsLoom Gateway
 * Description: Take a Bitcoin payment on SatsLoom at checkout. The order is marked paid when a signed invoice.settled webhook arrives.
 * Version: 0.2.0
 * Author: SatsLoom
 * Requires Plugins: woocommerce
 *
 * Install: copy this folder to wp-content/plugins/satsloom-gateway and activate it.
 * Then WooCommerce → Settings → Payments → SatsLoom.
 *
 * In SatsLoom, open API keys → Webhooks, add the webhook URL shown in these
 * settings, and paste that endpoint's signing secret here. The shop needs HTTPS
 * and pretty permalinks (any structure except "Plain").
 * A test-mode key (sl_test_) only marks orders paid when "Test mode" is checked.
 */

if (!defined("ABSPATH")) {
    exit;
}

add_action("plugins_loaded", function () {
    if (!class_exists("WC_Payment_Gateway")) {
        return;
    }

    class WC_Gateway_SatsLoom extends WC_Payment_Gateway {
        public function __construct() {
            $this->id = "satsloom";
            $this->method_title = "SatsLoom";
            $this->method_description = "Customers pay a SatsLoom invoice. The order is marked paid from the signed webhook, not from the browser redirect.";
            $this->has_fields = false;
            $this->supports = array("products");
            $this->init_form_fields();
            $this->init_settings();
            $this->title = $this->get_option("title");
            $this->description = $this->get_option("description");
            add_action("woocommerce_update_options_payment_gateways_" . $this->id, array($this, "process_admin_options"));
            add_action("woocommerce_api_satsloom", array($this, "handle_webhook"));
        }

        public function init_form_fields() {
            $this->form_fields = array(
                "enabled" => array(
                    "title" => "Enable",
                    "type" => "checkbox",
                    "label" => "Accept SatsLoom at checkout",
                    "default" => "no",
                ),
                "title" => array(
                    "title" => "Title",
                    "type" => "text",
                    "default" => "Bitcoin (SatsLoom)",
                ),
                "description" => array(
                    "title" => "Description",
                    "type" => "textarea",
                    "default" => "Pay with Bitcoin. You will confirm on the SatsLoom checkout page.",
                ),
                "api_url" => array(
                    "title" => "API URL",
                    "type" => "text",
                    "description" => "SatsLoom API origin, with no /api suffix.",
                    "default" => "",
                ),
                "checkout_url" => array(
                    "title" => "Checkout URL",
                    "type" => "text",
                    "description" => "SatsLoom site origin. The customer is sent to checkout there.",
                    "default" => "",
                ),
                "api_key" => array(
                    "title" => "API key",
                    "type" => "password",
                    "description" => "A key that can create payments. Use a test key only with test mode on.",
                    "default" => "",
                ),
                "webhook_secret" => array(
                    "title" => "Webhook secret",
                    "type" => "password",
                    "description" => "The signing secret of your SatsLoom webhook endpoint. Webhook URL: " . home_url("/wc-api/satsloom/"),
                    "default" => "",
                ),
                "testmode" => array(
                    "title" => "Test mode",
                    "type" => "checkbox",
                    "label" => "Mark orders paid when the webhook says the payment was a test.",
                    "default" => "yes",
                ),
            );
        }

        /**
         * Every invoice known for an order, including the single invoice
         * stored by plugin versions before 0.2.0. Seeding from the legacy
         * pair before recording a new invoice keeps a pre-upgrade open
         * invoice recognisable when its settled webhook arrives later.
         */
        private function invoices_with_legacy($order) {
            $invoices = $order->get_meta("_satsloom_invoices");
            $invoices = is_array($invoices) ? $invoices : array();
            $legacy_id = (string) $order->get_meta("_satsloom_invoice_id");
            if ($legacy_id !== "" && !array_key_exists($legacy_id, $invoices)) {
                $invoices[$legacy_id] = (string) $order->get_meta("_satsloom_amount_sats");
            }
            return $invoices;
        }

        public function process_payment($order_id) {
            $order = wc_get_order($order_id);
            if (!$order) {
                wc_add_notice("Order not found.", "error");
                return array("result" => "failure");
            }
            $currency = $order->get_currency();
            if (!in_array($currency, array("USD", "NGN", "SATS"), true)) {
                wc_add_notice("SatsLoom on this store accepts USD, NGN, or SATS.", "error");
                return array("result" => "failure");
            }
            $api = rtrim((string) $this->get_option("api_url"), "/");
            $checkout = rtrim((string) $this->get_option("checkout_url"), "/");
            $key = (string) $this->get_option("api_key");
            if ($api === "" || $checkout === "" || $key === "") {
                wc_add_notice("SatsLoom is not configured yet.", "error");
                return array("result" => "failure");
            }
            $payload = array(
                "orderId" => (string) $order->get_id(),
                "description" => "Order " . $order->get_order_number(),
                "redirectUrl" => $order->get_checkout_order_received_url(),
                "currency" => $currency === "SATS" ? "sats" : $currency,
                "amount" => $currency === "SATS" ? (string) (int) round((float) $order->get_total()) : $order->get_total(),
            );
            if ($currency === "SATS") {
                $payload["amountSats"] = $payload["amount"];
            }
            // Seed the invoice map from pre-0.2.0 meta before anything else:
            // recording only a new invoice would orphan a still-open legacy
            // invoice and its settled webhook would no longer match.
            $invoices = $this->invoices_with_legacy($order);
            $legacy_id = (string) $order->get_meta("_satsloom_invoice_id");
            $attempt_meta = $order->get_meta("_satsloom_attempt");
            $has_attempt = $attempt_meta !== "" && $attempt_meta !== null;
            $attempt = max(1, (int) $attempt_meta);
            $expires = strtotime((string) $order->get_meta("_satsloom_expires_at"));
            $expired = $expires && $expires <= time();
            // Pre-0.2.0 used wc-order-{id} with no attempt suffix and stored
            // no expiry. While that legacy invoice may still be open, keep
            // the old key form so a retry returns the same invoice instead
            // of minting a second one beside it. The marker is persisted
            // before the API call, so a lost response retries the old key.
            $use_legacy_key = $legacy_id !== "" && !$expired &&
                (!$has_attempt || (string) $order->get_meta("_satsloom_legacy_key") === "1");
            if ($expired) {
                // The legacy key was implicit attempt 1, so the first
                // suffixed key after it must be attempt 2, never attempt 1.
                $attempt = $use_legacy_key || !$has_attempt ? max(2, $attempt + 1) : $attempt + 1;
                $use_legacy_key = false;
            }
            $idempotency_key = $use_legacy_key
                ? "wc-order-" . $order->get_id()
                : "wc-order-" . $order->get_id() . "-" . $attempt;
            // Persist the seeded map, attempt and key form BEFORE the API
            // call. If the response is lost after SatsLoom created the
            // invoice, the retry reuses this exact key and gets that same
            // invoice back instead of creating a duplicate.
            $order->update_meta_data("_satsloom_invoices", $invoices);
            if ($use_legacy_key) {
                $order->update_meta_data("_satsloom_legacy_key", "1");
            } else {
                $order->update_meta_data("_satsloom_attempt", $attempt);
                $order->delete_meta_data("_satsloom_legacy_key");
            }
            $order->save();
            $response = wp_remote_post($api . "/api/invoices", array(
                "timeout" => 20,
                "headers" => array(
                    "Content-Type" => "application/json",
                    "Authorization" => "Bearer " . $key,
                    "Idempotency-Key" => $idempotency_key,
                ),
                "body" => wp_json_encode($payload),
            ));
            if (is_wp_error($response)) {
                wc_add_notice("SatsLoom could not start the payment.", "error");
                return array("result" => "failure");
            }
            $code = wp_remote_retrieve_response_code($response);
            $body = json_decode(wp_remote_retrieve_body($response), true);
            $data = is_array($body) ? ($body["data"] ?? null) : null;
            if ($code < 200 || $code >= 300 || !is_array($data) || empty($data["checkoutUrl"]) || empty($data["id"])) {
                $message = is_array($body) && !empty($body["error"]) ? $body["error"] : "SatsLoom could not start the payment.";
                wc_add_notice($message, "error");
                return array("result" => "failure");
            }
            // Keep every invoice of this order, legacy included: a late
            // payment to an earlier one must still be recognised. Re-seed
            // here too, in case meta changed while the API call ran.
            $invoices = $this->invoices_with_legacy($order);
            $invoices[$data["id"]] = (string) ($data["amountSats"] ?? "");
            $order->update_meta_data("_satsloom_invoices", $invoices);
            $order->update_meta_data("_satsloom_invoice_id", $data["id"]);
            $order->update_meta_data("_satsloom_amount_sats", $invoices[$data["id"]]);
            if (!$use_legacy_key) {
                $order->update_meta_data("_satsloom_attempt", $attempt);
                $order->delete_meta_data("_satsloom_legacy_key");
            }
            $order->update_meta_data("_satsloom_expires_at", (string) ($data["expiresAt"] ?? ""));
            $order->update_status("pending", "Waiting for the SatsLoom payment.");
            $order->save();
            return array(
                "result" => "success",
                "redirect" => $checkout . $data["checkoutUrl"],
            );
        }

        public function handle_webhook($raw_override = null) {
            $raw = $raw_override === null ? file_get_contents("php://input") : $raw_override;
            $secret = (string) $this->get_option("webhook_secret");
            $header = isset($_SERVER["HTTP_X_SATSLOOM_SIGNATURE"]) ? (string) $_SERVER["HTTP_X_SATSLOOM_SIGNATURE"] : "";
            $expected = "sha256=" . hash_hmac("sha256", $raw === false ? "" : $raw, $secret);
            if ($secret === "" || $header === "" || !hash_equals($expected, $header)) {
                status_header(401);
                echo "invalid signature";
                exit;
            }
            $event = json_decode($raw, true);
            if (!is_array($event) || ($event["event"] ?? "") !== "invoice.settled") {
                status_header(200);
                echo "ignored";
                exit;
            }
            $data = is_array($event["data"] ?? null) ? $event["data"] : array();
            $simulation = ($event["simulation"] ?? false) === true || ($data["simulation"] ?? false) === true;
            if ($simulation && $this->get_option("testmode") !== "yes") {
                status_header(200);
                echo "test payment ignored";
                exit;
            }
            $order_id = isset($data["orderId"]) ? absint($data["orderId"]) : 0;
            $order = $order_id ? wc_get_order($order_id) : false;
            $invoice_id = isset($data["invoiceId"]) ? (string) $data["invoiceId"] : (isset($event["invoiceId"]) ? (string) $event["invoiceId"] : "");
            // Always merge the pre-0.2.0 legacy pair, even when the map
            // already holds a newer invoice: the settled webhook may be
            // for the still-open legacy invoice.
            $invoices = $order ? $this->invoices_with_legacy($order) : array();
            if (!$order || $invoice_id === "" || !array_key_exists($invoice_id, $invoices)) {
                status_header(422);
                echo "order mismatch";
                exit;
            }
            $expected_sats = $invoices[$invoice_id];
            $paid_sats = isset($data["amountSats"]) ? (string) $data["amountSats"] : "";
            if ($expected_sats !== "" && $paid_sats !== "" && $expected_sats !== $paid_sats) {
                $order->add_order_note("SatsLoom amount did not match. Order was not marked paid.");
                status_header(422);
                echo "amount mismatch";
                exit;
            }
            if (!$order->is_paid()) {
                $order->payment_complete($invoice_id);
                $order->add_order_note($simulation ? "Marked paid from a SatsLoom test payment." : "Marked paid from SatsLoom.");
            } elseif ((string) $order->get_transaction_id() !== $invoice_id) {
                $order->add_order_note("SatsLoom: a second payment arrived on invoice " . $invoice_id . ". Check whether a refund is due.");
            }
            status_header(200);
            echo "ok";
            exit;
        }
    }
}, 11);

add_filter("woocommerce_payment_gateways", function ($gateways) {
    if (class_exists("WC_Gateway_SatsLoom")) {
        $gateways[] = "WC_Gateway_SatsLoom";
    }
    return $gateways;
});
