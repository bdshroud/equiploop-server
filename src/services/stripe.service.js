import Stripe from "stripe";

const DEFAULT_CURRENCY = "usd";

let cachedStripeClient = null;

/**
 * Returns whether real Stripe API calls should be used.
 */
export function isStripeConfigured() {
  const key = process.env.STRIPE_SECRET_KEY;
  return Boolean(key && key.trim() !== "" && key !== "sk_test_placeholder");
}

/**
 * Lazily returns a configured Stripe client instance.
 */
export function getStripeClient() {
  if (!cachedStripeClient) {
    cachedStripeClient = new Stripe(
      process.env.STRIPE_SECRET_KEY || "sk_test_placeholder",
      {
        apiVersion: "2024-06-20",
      }
    );
  }
  return cachedStripeClient;
}

/**
 * Converts a major-unit currency amount (e.g. USD dollars) into Stripe's smallest unit (cents).
 */
export function toStripeAmount(amount, currency = DEFAULT_CURRENCY) {
  const normalizedCurrency = String(currency || DEFAULT_CURRENCY).toLowerCase();
  const numeric = Number(amount);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new Error("Invalid deposit amount");
  }
  // Zero-decimal currencies (e.g. JPY, KRW) would not be multiplied by 100.
  const zeroDecimal = new Set(["jpy", "krw", "vnd", "clp"]);
  return zeroDecimal.has(normalizedCurrency)
    ? Math.round(numeric)
    : Math.round(numeric * 100);
}

/**
 * Converts a Stripe smallest-unit amount back to major units.
 */
export function fromStripeAmount(amount, currency = DEFAULT_CURRENCY) {
  const normalizedCurrency = String(currency || DEFAULT_CURRENCY).toLowerCase();
  const numeric = Number(amount);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  const zeroDecimal = new Set(["jpy", "krw", "vnd", "clp"]);
  return zeroDecimal.has(normalizedCurrency) ? numeric : numeric / 100;
}

/**
 * Creates a refundable security deposit hold using a Stripe PaymentIntent
 * with capture_method: "manual" alongside the rental checkout flow.
 *
 * Returns a normalized deposit state object ready to persist on the booking.
 */
export async function createDepositHold({
  bookingId,
  equipmentId,
  customerId,
  customerEmail,
  depositAmount,
  depositCurrency = DEFAULT_CURRENCY,
}) {
  const normalizedAmount = Number(depositAmount || 0);
  const currency = String(depositCurrency || DEFAULT_CURRENCY).toLowerCase();

  if (!Number.isFinite(normalizedAmount) || normalizedAmount <= 0) {
    return {
      depositAmount: 0,
      depositCurrency: currency,
      depositPaymentIntentId: null,
      depositStatus: "NONE",
      depositCapturedAmount: 0,
      clientSecret: null,
      isMock: !isStripeConfigured(),
    };
  }

  // Graceful mock mode when STRIPE_SECRET_KEY is not configured locally
  if (!isStripeConfigured()) {
    return {
      depositAmount: normalizedAmount,
      depositCurrency: currency,
      depositPaymentIntentId: `pi_deposit_mock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      depositStatus: "AUTHORIZED",
      depositCapturedAmount: 0,
      clientSecret: null,
      isMock: true,
    };
  }

  const stripe = getStripeClient();
  const paymentIntent = await stripe.paymentIntents.create({
    amount: toStripeAmount(normalizedAmount, currency),
    currency,
    capture_method: "manual",
    automatic_payment_methods: {
      enabled: true,
      allow_redirects: "never",
    },
    receipt_email: customerEmail || undefined,
    description: `Refundable security deposit hold for booking ${bookingId || "pending"}`,
    metadata: {
      bookingId: bookingId ? String(bookingId) : "",
      equipmentId: equipmentId ? String(equipmentId) : "",
      customerId: customerId ? String(customerId) : "",
      isSecurityDeposit: "true",
    },
  });

  const depositStatus =
    paymentIntent.status === "requires_capture" || paymentIntent.amount_capturable > 0
      ? "AUTHORIZED"
      : paymentIntent.status === "canceled"
        ? "RELEASED"
        : paymentIntent.status === "succeeded"
          ? "CAPTURED"
          : "AUTHORIZED";

  return {
    depositAmount: normalizedAmount,
    depositCurrency: currency,
    depositPaymentIntentId: paymentIntent.id,
    depositStatus,
    depositCapturedAmount: fromStripeAmount(paymentIntent.amount_received || 0, currency),
    clientSecret: paymentIntent.client_secret || null,
    isMock: false,
  };
}

/**
 * Cancels / releases an uncaptured Stripe security deposit hold.
 */
export async function releaseDepositHold({ paymentIntentId, reason }) {
  if (!paymentIntentId) {
    throw new Error("No deposit PaymentIntent ID associated with this booking");
  }

  // Mock hold release
  if (!isStripeConfigured() || paymentIntentId.startsWith("pi_deposit_mock_")) {
    return {
      id: paymentIntentId,
      status: "canceled",
      isMock: true,
    };
  }

  const stripe = getStripeClient();
  const canceled = await stripe.paymentIntents.cancel(paymentIntentId, {
    cancellation_reason: "requested_by_customer",
  });

  return {
    id: canceled.id,
    status: canceled.status,
    reason: reason || "Equipment returned intact",
    isMock: false,
  };
}

/**
 * Captures all or part of an authorized Stripe security deposit hold.
 */
export async function captureDepositHold({
  paymentIntentId,
  amount,
  currency = DEFAULT_CURRENCY,
  reason,
}) {
  if (!paymentIntentId) {
    throw new Error("No deposit PaymentIntent ID associated with this booking");
  }

  // Mock hold capture
  if (!isStripeConfigured() || paymentIntentId.startsWith("pi_deposit_mock_")) {
    return {
      id: paymentIntentId,
      status: "succeeded",
      capturedAmount: Number(amount),
      isMock: true,
    };
  }

  const stripe = getStripeClient();
  const captured = await stripe.paymentIntents.capture(paymentIntentId, {
    amount_to_capture: toStripeAmount(amount, currency),
    statement_descriptor_suffix: "DEPOSIT",
  });

  // Persist capture reason on metadata for auditability (best-effort)
  if (reason) {
    stripe.paymentIntents
      .update(paymentIntentId, {
        metadata: {
          depositCaptureReason: String(reason).slice(0, 500),
        },
      })
      .catch(() => {
        // Non-fatal metadata update
      });
  }

  return {
    id: captured.id,
    status: captured.status,
    capturedAmount: fromStripeAmount(captured.amount_received || toStripeAmount(amount, currency), currency),
    isMock: false,
  };
}
