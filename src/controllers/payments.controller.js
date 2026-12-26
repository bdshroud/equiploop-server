import { ObjectId } from "mongodb";
import { getCollection } from "../config/db.js";
import {
  fromStripeAmount,
  getStripeClient,
  isStripeConfigured,
} from "../services/stripe.service.js";

// POST /api/payments/create-checkout-session
export async function createCheckoutSession(req, res, next) {
  try {
    const { bookingId } = req.body;
    if (!bookingId) {
      return res.status(400).json({ success: false, message: "bookingId is required" });
    }

    let bookingObjId;
    try {
      bookingObjId = new ObjectId(bookingId);
    } catch {
      return res.status(400).json({ success: false, message: "Invalid booking ID format" });
    }

    const bookingsCollection = getCollection("bookings");
    const booking = await bookingsCollection.findOne({ _id: bookingObjId });

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const isAdmin = (req.user.role || "").toLowerCase() === "admin";
    if (booking.customerId !== req.user.id && !isAdmin) {
      return res.status(403).json({ success: false, message: "Unauthorized access to this booking" });
    }

    if (booking.paymentStatus === "Paid") {
      return res.status(400).json({ success: false, message: "Booking has already been paid" });
    }

    const clientUrl = process.env.CLIENT_URL || "http://localhost:3000";

    // If Stripe secret key is not configured, return mock checkout URL for local dev
    if (!isStripeConfigured()) {
      const mockSessionId = `mock_sess_${Date.now()}`;
      await bookingsCollection.updateOne(
        { _id: bookingObjId },
        {
          $set: {
            stripeSessionId: mockSessionId,
            updatedAt: new Date().toISOString(),
          },
        }
      );

      return res.status(200).json({
        success: true,
        sessionId: mockSessionId,
        url: `${clientUrl}/payment-success?session_id=${mockSessionId}&bookingId=${bookingId}`,
        isMock: true,
      });
    }

    const stripe = getStripeClient();
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: booking.depositCurrency || "usd",
            product_data: {
              name: `Rental: ${booking.equipmentTitle}`,
              description: `${booking.totalDays} day(s) rental (${booking.startDate} to ${booking.endDate}) + Service Fee`,
              images: booking.equipmentImage ? [booking.equipmentImage] : [],
            },
            unit_amount: Math.round(Number(booking.totalAmount) * 100), // in cents
          },
          quantity: 1,
        },
      ],
      mode: "payment",
      client_reference_id: bookingId,
      customer_email: req.user.email,
      metadata: {
        bookingId: bookingId,
        customerId: req.user.id,
        equipmentId: booking.equipmentId,
        isSecurityDeposit: "false",
      },
      success_url: `${clientUrl}/payment-success?session_id={CHECKOUT_SESSION_ID}&bookingId=${bookingId}`,
      cancel_url: `${clientUrl}/dashboard/rentals?payment=cancelled&bookingId=${bookingId}`,
    });

    await bookingsCollection.updateOne(
      { _id: bookingObjId },
      {
        $set: {
          stripeSessionId: session.id,
          updatedAt: new Date().toISOString(),
        },
      }
    );

    res.status(200).json({
      success: true,
      sessionId: session.id,
      url: session.url,
      isMock: false,
    });
  } catch (err) {
    console.error("[Stripe Session Error]", err);
    next(err);
  }
}

// GET /api/payments/verify-session/:sessionId
export async function verifyPaymentSession(req, res, next) {
  try {
    const { sessionId } = req.params;
    const { bookingId } = req.query;

    const bookingsCollection = getCollection("bookings");
    const paymentsCollection = getCollection("payments");

    // Handle mock payment for local development
    if (sessionId.startsWith("mock_sess_") && bookingId) {
      let query;
      try {
        query = { _id: new ObjectId(bookingId) };
      } catch {
        return res.status(400).json({ success: false, message: "Invalid booking ID" });
      }

      const booking = await bookingsCollection.findOne(query);
      if (!booking) {
        return res.status(404).json({ success: false, message: "Booking not found" });
      }

      const paidAt = new Date().toISOString();
      const depositAmount = Number(booking.depositAmount ?? booking.securityDeposit ?? 0);
      const depositStatus = booking.depositStatus ?? (depositAmount > 0 ? "AUTHORIZED" : "NONE");
      const depositCapturedAmount = Number(booking.depositCapturedAmount ?? 0);

      await bookingsCollection.updateOne(query, {
        $set: {
          paymentStatus: "Paid",
          status: "Confirmed",
          paidAt,
          updatedAt: paidAt,
        },
      });

      // Record in payments collection
      await paymentsCollection.updateOne(
        { stripeSessionId: sessionId },
        {
          $set: {
            bookingId: booking._id.toString(),
            customerId: booking.customerId,
            customerName: booking.customerName,
            customerEmail: booking.customerEmail,
            ownerId: booking.ownerId,
            equipmentId: booking.equipmentId,
            equipmentTitle: booking.equipmentTitle,
            amount: booking.totalAmount,
            rentalFee: booking.rentalFee,
            serviceFee: booking.serviceFee,
            securityDeposit: booking.securityDeposit,
            depositAmount,
            depositCurrency: booking.depositCurrency || "usd",
            depositPaymentIntentId: booking.depositPaymentIntentId || null,
            depositStatus,
            depositCapturedAmount,
            stripeSessionId: sessionId,
            stripePaymentIntentId: `pi_mock_${sessionId}`,
            paymentMethod: "card",
            status: "succeeded",
            paidAt,
            createdAt: paidAt,
          },
        },
        { upsert: true }
      );

      return res.status(200).json({
        success: true,
        message: "Payment successfully verified and recorded in payments collection",
        paymentStatus: "Paid",
        booking: { ...booking, paymentStatus: "Paid", status: "Confirmed" },
        depositStatus,
        depositCapturedAmount,
      });
    }

    if (!isStripeConfigured()) {
      return res.status(400).json({ success: false, message: "Stripe key not configured" });
    }

    const stripe = getStripeClient();
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.payment_status === "paid") {
      const bId = session.metadata?.bookingId || bookingId || session.client_reference_id;
      let booking = null;

      if (bId) {
        const query = { _id: new ObjectId(bId) };
        booking = await bookingsCollection.findOne(query);

        const paidAt = new Date().toISOString();
        await bookingsCollection.updateOne(query, {
          $set: {
            paymentStatus: "Paid",
            status: "Confirmed",
            stripePaymentIntentId: session.payment_intent,
            paidAt,
            updatedAt: paidAt,
          },
        });

        // Record in payments collection
        if (booking) {
          const depositAmount = Number(booking.depositAmount ?? booking.securityDeposit ?? 0);
          await paymentsCollection.updateOne(
            { stripeSessionId: session.id },
            {
              $set: {
                bookingId: booking._id.toString(),
                customerId: booking.customerId,
                customerName: booking.customerName,
                customerEmail: booking.customerEmail,
                ownerId: booking.ownerId,
                equipmentId: booking.equipmentId,
                equipmentTitle: booking.equipmentTitle,
                amount: booking.totalAmount,
                rentalFee: booking.rentalFee,
                serviceFee: booking.serviceFee,
                securityDeposit: booking.securityDeposit,
                depositAmount,
                depositCurrency: booking.depositCurrency || "usd",
                depositPaymentIntentId: booking.depositPaymentIntentId || null,
                depositStatus: booking.depositStatus ?? "NONE",
                depositCapturedAmount: Number(booking.depositCapturedAmount ?? 0),
                stripeSessionId: session.id,
                stripePaymentIntentId: session.payment_intent,
                paymentMethod: "card",
                status: "succeeded",
                paidAt,
                createdAt: paidAt,
              },
            },
            { upsert: true }
          );
        }
      }

      return res.status(200).json({
        success: true,
        message: "Payment successfully verified and confirmed",
        paymentStatus: "Paid",
        depositStatus: booking?.depositStatus ?? "NONE",
        depositCapturedAmount: Number(booking?.depositCapturedAmount ?? 0),
      });
    }

    res.status(200).json({
      success: false,
      message: `Payment status is ${session.payment_status}`,
      paymentStatus: session.payment_status,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Helper to locate a booking corresponding to a deposit PaymentIntent event.
 */
async function findDepositBooking(bookingsCollection, paymentIntent) {
  const isTaggedDeposit = paymentIntent.metadata?.isSecurityDeposit === "true";

  // Match explicitly by depositPaymentIntentId first (most reliable)
  const byIntentId = await bookingsCollection.findOne({
    depositPaymentIntentId: paymentIntent.id,
  });
  if (byIntentId) {
    return byIntentId;
  }

  // Fallback to metadata.bookingId only when explicitly tagged as a security deposit
  const bookingId = paymentIntent.metadata?.bookingId;
  if (isTaggedDeposit && bookingId) {
    try {
      return await bookingsCollection.findOne({ _id: new ObjectId(bookingId) });
    } catch {
      return null;
    }
  }

  return null;
}

// POST /api/payments/webhook
export async function handleStripeWebhook(req, res) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return res.status(200).json({ received: true, note: "Webhooks not configured" });
  }

  const sig = req.headers["stripe-signature"];
  const stripe = getStripeClient();

  let event;
  try {
    if (webhookSecret !== "whsec_placeholder") {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else {
      event = JSON.parse(req.body.toString("utf8"));
    }
  } catch (err) {
    console.error("[Stripe Webhook Signature Error]:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Idempotency: check if this Stripe event ID was already processed
  const processedEventsCollection = getCollection("processed_stripe_events");
  const existingEvent = await processedEventsCollection.findOne({
    stripeEventId: event.id,
  });
  if (existingEvent) {
    return res.status(200).json({ received: true, alreadyProcessed: true });
  }

  try {
    const bookingsCollection = getCollection("bookings");
    const paymentsCollection = getCollection("payments");
    const nowIso = new Date().toISOString();

    if (
      event.type === "payment_intent.amount_capturable_updated" ||
      event.type === "payment_intent.succeeded" ||
      event.type === "payment_intent.canceled"
    ) {
      const pi = event.data.object;
      const booking = await findDepositBooking(bookingsCollection, pi);

      if (booking) {
        const currency = booking.depositCurrency || pi.currency || "usd";
        const depositAmount = Number(booking.depositAmount ?? booking.securityDeposit ?? 0);

        if (event.type === "payment_intent.amount_capturable_updated") {
          const updateFields = {
            depositStatus: "AUTHORIZED",
            depositPaymentIntentId: pi.id,
            updatedAt: nowIso,
          };

          await bookingsCollection.updateOne({ _id: booking._id }, { $set: updateFields });
          await paymentsCollection.updateMany(
            { bookingId: booking._id.toString() },
            { $set: updateFields }
          );
        }

        if (event.type === "payment_intent.succeeded") {
          const capturedAmount = fromStripeAmount(pi.amount_received ?? 0, currency);
          const nextStatus =
            capturedAmount > 0 && depositAmount > 0 && capturedAmount < depositAmount
              ? "PARTIALLY_CAPTURED"
              : "CAPTURED";

          const updateFields = {
            depositStatus: nextStatus,
            depositCapturedAmount: capturedAmount > 0 ? capturedAmount : depositAmount,
            depositPaymentIntentId: pi.id,
            depositCapturedAt: nowIso,
            updatedAt: nowIso,
          };

          await bookingsCollection.updateOne({ _id: booking._id }, { $set: updateFields });
          await paymentsCollection.updateMany(
            { bookingId: booking._id.toString() },
            { $set: updateFields }
          );
        }

        if (event.type === "payment_intent.canceled") {
          const updateFields = {
            depositStatus: "RELEASED",
            depositCapturedAmount: 0,
            depositPaymentIntentId: pi.id,
            depositReleasedAt: nowIso,
            updatedAt: nowIso,
          };

          await bookingsCollection.updateOne({ _id: booking._id }, { $set: updateFields });
          await paymentsCollection.updateMany(
            { bookingId: booking._id.toString() },
            { $set: updateFields }
          );
        }
      }
    }

    // Record event as processed only after successful handling
    await processedEventsCollection.insertOne({
      stripeEventId: event.id,
      type: event.type,
      receivedAt: nowIso,
    });

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error(`[Stripe Webhook Handler Error] (${event.type}):`, err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to process webhook event",
    });
  }
}
