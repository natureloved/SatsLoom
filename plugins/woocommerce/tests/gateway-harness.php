<?php
/**
 * Minimal WordPress/WooCommerce stubs for gateway regression tests.
 *
 * Usage:
 *   php gateway-harness.php process <state.json>
 *   php gateway-harness.php webhook <state.json> <event.json>
 *
 * The state file carries order meta between the two processes, mirroring
 * how WooCommerce persists it between checkout and the webhook request.
 */

define("ABSPATH", __DIR__ . "/");

$mode = $argv[1] ?? "";
$state_file = $argv[2] ?? "";
if (!in_array($mode, array("process", "webhook"), true) || $state_file === "") {
    fwrite(STDERR, "usage: gateway-harness.php process|webhook <state.json>\n");
    exit(2);
}

$GLOBALS["satsloom_test_state_file"] = $state_file;
$GLOBALS["satsloom_test_hooks"] = array();
$GLOBALS["satsloom_test_api_call"] = null;

function satsloom_test_load_state() {
    $raw = file_get_contents($GLOBALS["satsloom_test_state_file"]);
    $state = json_decode($raw === false ? "{}" : $raw, true);
    return is_array($state) ? $state : array();
}

function satsloom_test_save_state($state) {
    file_put_contents(
        $GLOBALS["satsloom_test_state_file"],
        json_encode($state, JSON_PRETTY_PRINT) . "\n"
    );
}

class SatsLoom_Test_Order {
    public $state;

    public function __construct() {
        $this->state = satsloom_test_load_state();
        if (!isset($this->state["meta"]) || !is_array($this->state["meta"])) {
            $this->state["meta"] = array();
        }
    }

    public function get_id() { return 42; }
    public function get_order_number() { return "42"; }
    public function get_currency() { return "USD"; }
    public function get_total() { return "10.00"; }
    public function get_checkout_order_received_url() { return "https://shop.example/order-received/42"; }

    public function get_meta($key) {
        return $this->state["meta"][$key] ?? "";
    }

    public function update_meta_data($key, $value) {
        $this->state["meta"][$key] = $value;
    }

    public function delete_meta_data($key) {
        unset($this->state["meta"][$key]);
    }

    public function save() {
        satsloom_test_save_state($this->state);
    }

    public function update_status($status, $note = "") {
        $this->state["status"] = $status;
        $this->state["notes"][] = $note;
    }

    public function is_paid() {
        return !empty($this->state["paid"]);
    }

    public function payment_complete($transaction_id = "") {
        $this->state["paid"] = true;
        $this->state["transaction_id"] = $transaction_id;
        $this->save();
    }

    public function get_transaction_id() {
        return $this->state["transaction_id"] ?? "";
    }

    public function add_order_note($note) {
        $this->state["notes"][] = $note;
        $this->save();
    }
}

$GLOBALS["satsloom_test_order"] = new SatsLoom_Test_Order();

class WC_Payment_Gateway {
    public $id;
    public $method_title;
    public $method_description;
    public $has_fields;
    public $supports;
    public $title;
    public $description;
    public $form_fields = array();
    private $options = array(
        "title" => "Bitcoin (SatsLoom)",
        "description" => "Pay with Bitcoin.",
        "api_url" => "https://api.example",
        "checkout_url" => "https://checkout.example",
        "api_key" => "sl_test_key",
        "webhook_secret" => "test-secret",
        "testmode" => "yes",
    );

    public function init_settings() {}
    public function process_admin_options() {}

    public function get_option($key) {
        return $this->options[$key] ?? "";
    }
}

function add_action($hook, $callback) {
    $GLOBALS["satsloom_test_hooks"][$hook][] = $callback;
}

function add_filter($hook, $callback) {
    $GLOBALS["satsloom_test_hooks"][$hook][] = $callback;
}

function home_url($path = "") {
    return "https://shop.example" . $path;
}

function wc_add_notice($message, $type = "success") {
    $GLOBALS["satsloom_test_notices"][] = array($type, $message);
}

function wc_get_order($order_id) {
    return (int) $order_id === 42 ? $GLOBALS["satsloom_test_order"] : false;
}

function wp_json_encode($data) {
    return json_encode($data);
}

function wp_remote_post($url, $args) {
    // Capture what was already persisted when the API call happened. The
    // regression is about state saved before this point, not after it.
    $persisted = satsloom_test_load_state();
    $GLOBALS["satsloom_test_api_call"] = array(
        "url" => $url,
        "idempotency_key" => $args["headers"]["Idempotency-Key"] ?? "",
        "persisted_meta" => $persisted["meta"] ?? array(),
    );
    return array(
        "code" => 201,
        "body" => json_encode(array(
            "data" => array(
                "id" => "invoice-new",
                "amountSats" => "800",
                "checkoutUrl" => "/checkout/invoice-new",
                "expiresAt" => gmdate("c", time() + 3600),
            ),
        )),
    );
}

function is_wp_error($value) {
    return false;
}

function wp_remote_retrieve_response_code($response) {
    return $response["code"];
}

function wp_remote_retrieve_body($response) {
    return $response["body"];
}

function absint($value) {
    return abs((int) $value);
}

function status_header($code) {
    $state = satsloom_test_load_state();
    $state["webhook_status"] = $code;
    satsloom_test_save_state($state);
}

require dirname(__DIR__) . "/satsloom-gateway/satsloom-gateway.php";

foreach ($GLOBALS["satsloom_test_hooks"]["plugins_loaded"] ?? array() as $callback) {
    $callback();
}

$gateway = new WC_Gateway_SatsLoom();

if ($mode === "process") {
    $result = $gateway->process_payment(42);
    echo json_encode(array(
        "result" => $result,
        "api_call" => $GLOBALS["satsloom_test_api_call"],
        "state" => satsloom_test_load_state(),
    )) . "\n";
    exit(0);
}

// Webhook mode: argv[3] is the signed event body file. The gateway reads
// php://input in production; the harness passes the same bytes directly.
$event_file = $argv[3] ?? "";
$event_raw = $event_file === "" ? "" : file_get_contents($event_file);
$_SERVER["HTTP_X_SATSLOOM_SIGNATURE"] = "sha256=" . hash_hmac("sha256", $event_raw === false ? "" : $event_raw, "test-secret");
$gateway->handle_webhook($event_raw === false ? "" : $event_raw);
