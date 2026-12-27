import { ObjectId } from "mongodb";
import { getCollection } from "../config/db.js";
import { sendBookingCompletedEmail } from "../services/email.service.js";
import { findConflictingBooking, normalizeDateString } from "../utils/availability.js";
import { evaluateServiceDue } from "./equipment.controller.js";
import {
  createDepositHold,
  releaseDepositHold,
  captureDepositHold,
} from "../services/stripe.service.js";
function validateCaptureDepositPayload(body) {
  if (!body || typeof body !== "object") {
    return { success: false, message: "Invalid capture payload" };
  }

  let amount;
  if (body.amount !== undefined) {
    if (typeof body.amount !== "number" || !Number.isFinite(body.amount) || body.amount <= 0) {
      return { success: false, message: "Capture amount must be greater than 0" };
    }
    amount = body.amount;
  }

  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 1) {
    return { success: false, message: "Reason is required for deposit capture" };
  }
  if (reason.length > 500) {
    return { success: false, message: "Reason must be 500 characters or fewer" };
  }

  return { success: true, data: { amount, reason } };
}

// POST /api/bookings
export async function createBooking(req, res, next) {
  try {
    const {
      equipmentId,
      startDate,
      endDate,
      deliveryOption = "Pickup",
      deliveryAddress = "",
      notes = "",
      customerPhone = "",
      depositAmount = 0,
      depositCurrency = "usd",
    } = req.body;

    if (!equipmentId || !startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: "equipmentId, startDate, and endDate are required",
      });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid date format" });
    }

    if (start > end) {
      return res.status(400).json({ success: false, message: "startDate cannot be after endDate" });
    }

    // Calculate days (inclusive, minimum 1 day)
    const diffTime = Math.abs(end.getTime() - start.getTime());
    const totalDays = Math.max(1, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));

    let equipObjId;
    try {
      equipObjId = new ObjectId(equipmentId);
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const equipment = await equipmentCollection.findOne({ _id: equipObjId });

    if (!equipment) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    if (!equipment.availability || equipment.status !== "Approved") {
      return res.status(400).json({
        success: false,
        message: "This equipment is currently not available for rent",
      });
    }

    // Prevent owner from renting their own equipment
    if (equipment.ownerId === req.user.id) {
      return res.status(400).json({
        success: false,
        message: "You cannot rent your own equipment listing",
      });
    }

    // Check date collision with existing Confirmed or Active bookings
    const normalizedStartDate = normalizeDateString(startDate) || start.toISOString().split("T")[0];
    const normalizedEndDate = normalizeDateString(endDate) || end.toISOString().split("T")[0];
    const bookingsCollection = getCollection("bookings");
    const conflict = await findConflictingBooking(
      bookingsCollection,
      equipmentId,
      normalizedStartDate,
      normalizedEndDate
    );

    if (conflict) {
      return res.status(409).json({
        success: false,
        message: "Equipment is already booked for these selected dates. Please choose another date range.",
      });
    }

    // Calculate rental totals
    const dailyRate = Number(equipment.pricePerDay || 0);
    const rentalFee = dailyRate * totalDays;
    const securityDeposit = Number(equipment.securityDeposit || 0);
    const effectiveDepositAmount =
      Number(depositAmount) > 0 ? Number(depositAmount) : securityDeposit;
    const normalizedDepositCurrency = String(depositCurrency || "usd").toLowerCase();
    const serviceFee = Math.round(rentalFee * 0.05) || 10; // 5% marketplace service fee or min $10
    const totalAmount = rentalFee + securityDeposit + serviceFee;

    const nowIso = new Date().toISOString();

    const newBooking = {
      equipmentId: equipmentId,
      equipmentTitle: equipment.title,
      equipmentImage: equipment.images?.[0] || "",
      equipmentCategory: equipment.category,
      ownerId: equipment.ownerId,
      ownerName: equipment.ownerName || "Equipment Owner",
      ownerEmail: equipment.ownerEmail || "",
      customerId: req.user.id,
      customerName: req.user.name || "Customer",
      customerEmail: req.user.email,
      customerPhone: customerPhone || req.user.phone || "",
      startDate: start.toISOString().split("T")[0],
      endDate: end.toISOString().split("T")[0],
      totalDays,
      dailyRate,
      rentalFee,
      securityDeposit,
      serviceFee,
      totalAmount,
      deliveryOption,
      deliveryAddress,
      notes,
      status: "Pending",
      paymentStatus: "Unpaid",
      // Security deposit tracking fields
      depositAmount: effectiveDepositAmount,
      depositCurrency: normalizedDepositCurrency,
      depositPaymentIntentId: null,
      depositStatus: "NONE",
      depositCapturedAmount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const result = await bookingsCollection.insertOne(newBooking);
    const bookingIdStr = result.insertedId.toString();

    // Create a manual-capture PaymentIntent for the security deposit if applicable
    let depositState = {
      depositAmount: effectiveDepositAmount,
      depositCurrency: normalizedDepositCurrency,
      depositPaymentIntentId: null,
      depositStatus: "NONE",
      depositCapturedAmount: 0,
    };

    if (effectiveDepositAmount > 0) {
      try {
        const hold = await createDepositHold({
          bookingId: bookingIdStr,
          equipmentId,
          customerId: req.user.id,
          customerEmail: req.user.email,
          depositAmount: effectiveDepositAmount,
          depositCurrency: normalizedDepositCurrency,
        });
        depositState = {
          depositAmount: hold.depositAmount,
          depositCurrency: hold.depositCurrency,
          depositPaymentIntentId: hold.depositPaymentIntentId,
          depositStatus: hold.depositStatus,
          depositCapturedAmount: hold.depositCapturedAmount,
        };
      } catch (depositErr) {
        console.error(
          `[Bookings Controller] Failed to create deposit hold for ${bookingIdStr}:`,
          depositErr.message
        );
        depositState.depositStatus = "FAILED";
      }

      await bookingsCollection.updateOne(
        { _id: result.insertedId },
        {
          $set: {
            ...depositState,
            updatedAt: new Date().toISOString(),
          },
        }
      );

      // Record deposit hold in payments collection for audit trail
      const paymentsCollection = getCollection("payments");
      await paymentsCollection.updateOne(
        { bookingId: bookingIdStr, type: "deposit" },
        {
          $setOnInsert: {
            bookingId: bookingIdStr,
            type: "deposit",
            customerId: req.user.id,
            customerName: req.user.name || "Customer",
            customerEmail: req.user.email,
            ownerId: equipment.ownerId,
            equipmentId: equipmentId,
            equipmentTitle: equipment.title,
            amount: depositState.depositAmount,
            rentalFee,
            serviceFee,
            securityDeposit: depositState.depositAmount,
            depositAmount: depositState.depositAmount,
            depositCurrency: depositState.depositCurrency,
            depositPaymentIntentId: depositState.depositPaymentIntentId,
            depositStatus: depositState.depositStatus,
            depositCapturedAmount: depositState.depositCapturedAmount,
            stripeSessionId: "",
            stripePaymentIntentId: depositState.depositPaymentIntentId,
            paymentMethod: "card",
            status: depositState.depositStatus,
            createdAt: nowIso,
            updatedAt: new Date().toISOString(),
          },
        },
        { upsert: true }
      );
    }

    res.status(201).json({
      success: true,
      message: "Booking request created successfully",
      data: { _id: result.insertedId, ...newBooking, ...depositState },
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/my-bookings (Customer) with optional pagination
export async function getMyBookings(req, res, next) {
  try {
    const { page, limit } = req.query;
    const bookingsCollection = getCollection("bookings");
    const query = { customerId: req.user.id };

    if (page || limit) {
      const pageNum = Math.max(1, parseInt(page || "1", 10));
      const pageSize = Math.max(1, Math.min(100, parseInt(limit || "10", 10)));
      const skip = (pageNum - 1) * pageSize;

      const total = await bookingsCollection.countDocuments(query);
      const bookings = await bookingsCollection
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pageSize)
        .toArray();

      return res.status(200).json({
        success: true,
        data: bookings,
        pagination: {
          total,
          page: pageNum,
          limit: pageSize,
          totalPages: Math.ceil(total / pageSize),
        },
      });
    }

    const bookings = await bookingsCollection
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      data: bookings,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/owner-bookings (Owner) with optional pagination
export async function getOwnerBookings(req, res, next) {
  try {
    const { page, limit } = req.query;
    const bookingsCollection = getCollection("bookings");
    const query = { ownerId: req.user.id };

    if (page || limit) {
      const pageNum = Math.max(1, parseInt(page || "1", 10));
      const pageSize = Math.max(1, Math.min(100, parseInt(limit || "10", 10)));
      const skip = (pageNum - 1) * pageSize;

      const total = await bookingsCollection.countDocuments(query);
      const bookings = await bookingsCollection
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pageSize)
        .toArray();

      return res.status(200).json({
        success: true,
        data: bookings,
        pagination: {
          total,
          page: pageNum,
          limit: pageSize,
          totalPages: Math.ceil(total / pageSize),
        },
      });
    }

    const bookings = await bookingsCollection
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    res.status(200).json({
      success: true,
      data: bookings,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/admin/all (Admin)
export async function getAdminBookings(req, res, next) {
  try {
    const { status, paymentStatus, page = 1, limit = 20 } = req.query;
    const query = {};
    if (status) query.status = status;
    if (paymentStatus) query.paymentStatus = paymentStatus;

    const pageNum = Math.max(1, parseInt(page, 10));
    const pageSize = Math.max(1, Math.min(100, parseInt(limit, 10)));
    const skip = (pageNum - 1) * pageSize;

    const bookingsCollection = getCollection("bookings");
    const total = await bookingsCollection.countDocuments(query);
    const bookings = await bookingsCollection
      .find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize)
      .toArray();

    res.status(200).json({
      success: true,
      data: bookings,
      pagination: {
        total,
        page: pageNum,
        limit: pageSize,
        totalPages: Math.ceil(total / pageSize),
      },
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/:id
export async function getBookingById(req, res, next) {
  try {
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid booking ID format" });
    }

    const bookingsCollection = getCollection("bookings");
    const booking = await bookingsCollection.findOne(query);

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    // Check authorization: must be customer, owner, or Admin
    if (
      booking.customerId !== req.user.id &&
      booking.ownerId !== req.user.id &&
      req.user.role !== "Admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to view this booking",
      });
    }

    res.status(200).json({
      success: true,
      data: booking,
    });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/bookings/:id/status
export async function updateBookingStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const validStatuses = ["Pending", "Confirmed", "Active", "Completed", "Cancelled"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: [${validStatuses.join(", ")}]`,
      });
    }

    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid booking ID format" });
    }

    const bookingsCollection = getCollection("bookings");
    const booking = await bookingsCollection.findOne(query);

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const isCustomer = booking.customerId === req.user.id;
    const isOwner = booking.ownerId === req.user.id;
    const isAdmin = req.user.role === "Admin";

    // Permission rules:
    // Customer can only cancel their own pending booking
    if (isCustomer && !isOwner && !isAdmin) {
      if (status !== "Cancelled" || booking.status !== "Pending") {
        return res.status(403).json({
          success: false,
          message: "Customers can only cancel pending bookings",
        });
      }
    } else if (!isOwner && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to update this booking status",
      });
    }

    const updateDoc = {
      status,
      updatedAt: new Date().toISOString(),
    };

    if (status === "Completed") {
      updateDoc.completedAt = new Date().toISOString();
    }

    await bookingsCollection.updateOne(query, { $set: updateDoc });
    const updated = await bookingsCollection.findOne(query);

    // Requirement 4: Automated email notification upon booking completion
    if (status === "Completed" && updated) {
      sendBookingCompletedEmail(updated).catch((err) =>
        console.error(`[Bookings Controller] Failed to send completion email for ${updated._id}:`, err.message)
      );
    }

    res.status(200).json({
      success: true,
      message: `Booking status updated to "${status}"`,
      data: updated,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/bookings/:id/deposit/release
// Cancels/releases an uncaptured security deposit hold (Owner or Admin only)
export async function releaseDeposit(req, res, next) {
  try {
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid booking ID format" });
    }

    const bookingsCollection = getCollection("bookings");
    const existing = await bookingsCollection.findOne(query);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const isAdmin = (req.user.role || "").toLowerCase() === "admin";
    if (existing.ownerId !== req.user.id && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to release the deposit for this booking",
      });
    }

    if (existing.depositStatus !== "AUTHORIZED") {
      return res.status(400).json({
        success: false,
        message: `Deposit hold cannot be released from status "${existing.depositStatus || "NONE"}"`,
      });
    }

    if (existing.depositPaymentIntentId) {
      await releaseDepositHold({
        paymentIntentId: existing.depositPaymentIntentId,
        reason: "Equipment returned intact",
      });
    }

    const nowIso = new Date().toISOString();
    await bookingsCollection.updateOne(query, {
      $set: {
        depositStatus: "RELEASED",
        depositCapturedAmount: 0,
        depositReleasedAt: nowIso,
        updatedAt: nowIso,
      },
    });

    const paymentsCollection = getCollection("payments");
    await paymentsCollection.updateMany(
      { bookingId: existing._id.toString() },
      {
        $set: {
          depositStatus: "RELEASED",
          depositCapturedAmount: 0,
          updatedAt: nowIso,
        },
      }
    );

    const updated = await bookingsCollection.findOne(query);

    res.status(200).json({
      success: true,
      message: "Security deposit hold released successfully",
      data: updated,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/bookings/:id/deposit/capture
// Captures full or partial security deposit hold (Owner or Admin only)
export async function captureDeposit(req, res, next) {
  try {
    const { id } = req.params;
    const parsed = validateCaptureDepositPayload(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: parsed.message || "Invalid capture payload",
      });
    }

    const { amount, reason } = parsed.data;

    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid booking ID format" });
    }

    const bookingsCollection = getCollection("bookings");
    const existing = await bookingsCollection.findOne(query);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const isAdmin = (req.user.role || "").toLowerCase() === "admin";
    if (existing.ownerId !== req.user.id && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to capture the deposit for this booking",
      });
    }

    if (existing.depositStatus !== "AUTHORIZED") {
      return res.status(400).json({
        success: false,
        message: `Deposit hold cannot be captured from status "${existing.depositStatus || "NONE"}"`,
      });
    }

    const depositAmount = Number(existing.depositAmount ?? existing.securityDeposit ?? 0);
    if (depositAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "This booking does not have a security deposit hold to capture",
      });
    }

    const captureAmount = amount !== undefined ? Number(amount) : depositAmount;
    if (captureAmount > depositAmount) {
      return res.status(400).json({
        success: false,
        message: `Capture amount (${captureAmount}) cannot exceed deposit amount (${depositAmount})`,
      });
    }

    let finalCapturedAmount = captureAmount;
    if (existing.depositPaymentIntentId) {
      const captureResult = await captureDepositHold({
        paymentIntentId: existing.depositPaymentIntentId,
        amount: captureAmount,
        currency: existing.depositCurrency || "usd",
        reason,
      });
      finalCapturedAmount = captureResult.capturedAmount;
    }

    const nextStatus =
      finalCapturedAmount < depositAmount ? "PARTIALLY_CAPTURED" : "CAPTURED";
    const nowIso = new Date().toISOString();

    await bookingsCollection.updateOne(query, {
      $set: {
        depositStatus: nextStatus,
        depositCapturedAmount: finalCapturedAmount,
        depositCaptureReason: reason,
        depositCapturedAt: nowIso,
        updatedAt: nowIso,
      },
    });

    const paymentsCollection = getCollection("payments");
    await paymentsCollection.updateMany(
      { bookingId: existing._id.toString() },
      {
        $set: {
          depositStatus: nextStatus,
          depositCapturedAmount: finalCapturedAmount,
          depositCaptureReason: reason,
          updatedAt: nowIso,
        },
      }
    );

    const updated = await bookingsCollection.findOne(query);

    res.status(200).json({
      success: true,
      message:
        nextStatus === "CAPTURED"
          ? "Security deposit captured in full successfully"
          : "Security deposit partially captured successfully",
      data: updated,
    });
  } catch (err) {
    next(err);
  }
}
