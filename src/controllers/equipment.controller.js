import { ObjectId } from "mongodb";
import { getCollection } from "../config/db.js";
import { sendBookingCompletedEmail } from "../services/email.service.js";
import {
  findConflictingBooking,
  getUnavailableEquipmentIds,
  isValidDateRange,
  normalizeDateString,
} from "../utils/availability.js";

/** Check if [startDate, endDate] overlaps any Confirmed/Active booking OR maintenance window */
async function checkOverlap(
  startDate,
  endDate,
  bookingsCollection,
  equipmentId,
  maintenanceWindows = []
) {
  const start = new Date(startDate);
  const end = new Date(endDate);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || start > end) {
    return { conflict: false, reason: "Invalid date range" };
  }

  // 1) Check existing bookings
  const conflict = await findConflictingBooking(
    bookingsCollection,
    equipmentId,
    startDate,
    endDate
  );
  if (conflict) {
    return { conflict: true, reason: "Equipment already booked for these dates" };
  }

  // 2) Check maintenance windows
  const windows = Array.isArray(maintenanceWindows) ? maintenanceWindows : [];
  for (const mw of windows) {
    const mwStart = new Date(mw.startDate);
    const mwEnd = new Date(mw.endDate);
    if (!isNaN(mwStart.getTime()) && !isNaN(mwEnd.getTime())) {
      if (start <= mwEnd && end >= mwStart) {
        return {
          conflict: true,
          reason: `Equipment has scheduled maintenance from ${mw.startDate} to ${mw.endDate}: ${mw.reason}`,
        };
      }
    }
  }

  return { conflict: false, reason: "No conflicts" };
}

/* ──────────────────────────────────────── 
   GET /api/equipment
   ──────────────────────────────────────── */
export async function getAllEquipment(req, res, next) {
  try {
    const {
      search,
      category,
      rentalType,
      location,
      minPrice,
      maxPrice,
      rating,
      availability,
      sort = "newest",
      page = 1,
      limit = 12,
      ownerId,
      status,
    } = req.query;

    const query = {};

    // By default, public queries only see "Approved" equipment
    if (status) {
      query.status = status;
    } else if (!ownerId) {
      query.status = "Approved";
    }

    if (ownerId) {
      query.ownerId = ownerId;
    }

    if (category && category !== "All") {
      query.category = { $regex: new RegExp(`^${category}$`, "i") };
    }

    if (rentalType && rentalType !== "All") {
      query.rentalType = { $regex: new RegExp(`^${rentalType}$`, "i") };
    }

    if (location && location.trim() !== "") {
      const loc = location.trim();
      query.$or = query.$or || [];
      query.$or.push(
        { "location.city": { $regex: loc, $options: "i" } },
        { "location.state": { $regex: loc, $options: "i" } },
        { "location.address": { $regex: loc, $options: "i" } },
        { locationString: { $regex: loc, $options: "i" } }
      );
    }

    if (availability !== undefined && availability !== "") {
      query.availability = availability === "true" || availability === true;
    }

    if (minPrice || maxPrice) {
      query.pricePerDay = {};
      if (minPrice) query.pricePerDay.$gte = Number(minPrice);
      if (maxPrice) query.pricePerDay.$lte = Number(maxPrice);
    }

    if (rating) {
      query.rating = { $gte: Number(rating) };
    }

    // Search by Equipment Name / Title or Location
    if (search && search.trim() !== "") {
      const searchTerm = search.trim();
      const searchConditions = [
        { title: { $regex: searchTerm, $options: "i" } },
        { equipmentName: { $regex: searchTerm, $options: "i" } },
        { description: { $regex: searchTerm, $options: "i" } },
        { category: { $regex: searchTerm, $options: "i" } },
        { brand: { $regex: searchTerm, $options: "i" } },
        { model: { $regex: searchTerm, $options: "i" } },
        { "location.city": { $regex: searchTerm, $options: "i" } },
        { "location.state": { $regex: searchTerm, $options: "i" } },
      ];

      if (query.$or) {
        query.$and = [{ $or: query.$or }, { $or: searchConditions }];
        delete query.$or;
      } else {
        query.$or = searchConditions;
      }
    }

    let sortOptions = { createdAt: -1 };
    if (sort === "price-asc") {
      sortOptions = { pricePerDay: 1 };
    } else if (sort === "price-desc") {
      sortOptions = { pricePerDay: -1 };
    } else if (sort === "rating-desc") {
      sortOptions = { rating: -1, totalReviews: -1 };
    } else if (sort === "popular") {
      sortOptions = { totalBookings: -1, rating: -1 };
    } else if (sort === "recently-added" || sort === "newest") {
      sortOptions = { createdAt: -1 };
    }

    const pageNum = Math.max(1, parseInt(page, 10));
    const pageSize = Math.max(1, Math.min(100, parseInt(limit, 10)));
    const skip = (pageNum - 1) * pageSize;

    const equipmentCollection = getCollection("equipment");
    const totalCount = await equipmentCollection.countDocuments(query);

    const items = await equipmentCollection
      .find(query)
      .sort(sortOptions)
      .skip(skip)
      .limit(pageSize)
      .toArray();

    res.status(200).json({
      success: true,
      data: items,
      pagination: {
        total: totalCount,
        page: pageNum,
        limit: pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      },
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   GET /api/equipment/featured
   ──────────────────────────────────────── */
export async function getFeaturedEquipment(req, res, next) {
  try {
    const equipmentCollection = getCollection("equipment");
    const items = await equipmentCollection
      .find({ status: "Approved" })
      .sort({ rating: -1, totalReviews: -1, createdAt: -1 })
      .limit(6)
      .toArray();

    res.status(200).json({
      success: true,
      data: items,
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   GET /api/equipment/availability
   ──────────────────────────────────────── */
export async function getUnavailableEquipment(req, res, next) {
  try {
    const { startDate, endDate } = req.query;
    if (!startDate || !endDate || !isValidDateRange(String(startDate), String(endDate))) {
      return res.status(400).json({
        success: false,
        message: "Valid startDate and endDate query parameters are required (startDate <= endDate).",
      });
    }

    const start = normalizeDateString(String(startDate));
    const end = normalizeDateString(String(endDate));
    const bookingsCollection = getCollection("bookings");
    const unavailableEquipmentIds = await getUnavailableEquipmentIds(
      bookingsCollection,
      start,
      end
    );

    res.status(200).json({
      success: true,
      data: {
        startDate: start,
        endDate: end,
        unavailableEquipmentIds,
      },
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   GET /api/equipment/:id
   ──────────────────────────────────────── */
export async function getEquipmentById(req, res, next) {
  try {
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const item = await equipmentCollection.findOne(query);

    if (!item) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    const reviewsCollection = getCollection("reviews");
    const reviews = await reviewsCollection
      .find({ equipmentId: id })
      .sort({ createdAt: -1 })
      .limit(10)
      .toArray();

    res.status(200).json({
      success: true,
      data: {
        ...item,
        reviews,
      },
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   POST /api/equipment (Owner only)
   ──────────────────────────────────────── */
export async function createEquipment(req, res, next) {
  try {
    const {
      title,
      equipmentName,
      category,
      description,
      images,
      pricePerDay,
      rentalPrice,
      rentalType = "Daily",
      securityDeposit = 0,
      availableQuantity = 1,
      specifications,
      condition = "Excellent",
      brand = "",
      model = "",
      location,
      rentalTerms = "Standard commercial rental terms apply. Operator ID and deposit required upon delivery.",
      availability = true,
    } = req.body;

    const finalTitle = (title || equipmentName || "").trim();
    const finalPrice = Number(pricePerDay || rentalPrice);

    if (!finalTitle || !category || !finalPrice) {
      return res.status(400).json({
        success: false,
        message: "Equipment Name, category, and rental price are required fields",
      });
    }

    const equipmentCollection = getCollection("equipment");

    const newEquipment = {
      title: finalTitle,
      equipmentName: finalTitle,
      category: category.trim(),
      description: description ? description.trim() : "",
      images: Array.isArray(images) && images.length > 0 ? images : [
        "https://images.unsplash.com/photo-1581092160607-ee22621dd758?auto=format&fit=crop&w=800&q=80"
      ],
      pricePerDay: finalPrice,
      rentalPrice: finalPrice,
      rentalType: rentalType || "Daily",
      securityDeposit: Number(securityDeposit || 0),
      availableQuantity: Number(availableQuantity || 1),
      specifications: specifications || {},
      condition: condition || "Excellent",
      brand: brand || "",
      model: model || "",
      location: location || { city: "Austin", state: "TX", address: "Commercial Fleet Depot" },
      rentalTerms: rentalTerms || "Refundable damage deposit required. Certified operator only.",
      availability: Boolean(availability),
      ownerId: req.user.id,
      ownerName: req.user.name || "Equipment Owner",
      ownerEmail: req.user.email,
      status: "Pending", // Default pending per assignment requirement
      isFeatured: false,
      rating: 5.0,
      totalReviews: 0,
      totalBookings: 0,
      operatingHours: 0,
      serviceIntervalHours: null,
      lastServicedAt: null,
      serviceStatus: "OK",
      maintenanceWindows: [],
      maintenanceLogs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const result = await equipmentCollection.insertOne(newEquipment);

    res.status(201).json({
      success: true,
      message: "Equipment listing created successfully (Pending Admin Review)",
      data: { _id: result.insertedId, ...newEquipment },
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   PUT /api/equipment/:id
   ──────────────────────────────────────── */
export async function updateEquipment(req, res, next) {
  try {
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const existing = await equipmentCollection.findOne(query);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    if (existing.ownerId !== req.user.id && req.user.role !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to update this equipment listing",
      });
    }

    const updates = { ...req.body };
    delete updates._id;
    delete updates.ownerId;
    delete updates.createdAt;
    updates.updatedAt = new Date().toISOString();

    if (updates.pricePerDay || updates.rentalPrice) {
      const p = Number(updates.pricePerDay || updates.rentalPrice);
      updates.pricePerDay = p;
      updates.rentalPrice = p;
    }
    if (updates.title || updates.equipmentName) {
      const t = updates.title || updates.equipmentName;
      updates.title = t;
      updates.equipmentName = t;
    }
    if (updates.availableQuantity) updates.availableQuantity = Number(updates.availableQuantity);
    if (updates.securityDeposit) updates.securityDeposit = Number(updates.securityDeposit);

    await equipmentCollection.updateOne(query, { $set: updates });
    const updated = await equipmentCollection.findOne(query);

    res.status(200).json({
      success: true,
      message: "Equipment updated successfully",
      data: updated,
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   DELETE /api/equipment/:id
   ──────────────────────────────────────── */
export async function deleteEquipment(req, res, next) {
  try {
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const existing = await equipmentCollection.findOne(query);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    if (existing.ownerId !== req.user.id && req.user.role !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to delete this equipment listing",
      });
    }

    await equipmentCollection.deleteOne(query);

    res.status(200).json({
      success: true,
      message: "Equipment listing deleted successfully",
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   PATCH /api/equipment/:id/status (Admin only: Approve/Reject)
   ──────────────────────────────────────── */
export async function updateEquipmentStatus(req, res, next) {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!["Approved", "Pending", "Rejected"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be 'Approved', 'Pending', or 'Rejected'",
      });
    }

    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const result = await equipmentCollection.updateOne(query, {
      $set: { status, updatedAt: new Date().toISOString() },
    });

    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    res.status(200).json({
      success: true,
      message: `Equipment status updated to "${status}"`,
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   GET /api/equipment/:id/maintenance-windows
   ──────────────────────────────────────── */
export async function getEquipmentMaintenanceWindows(req, res, next) {
  try {
    const { id } = req.params;
    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const item = await equipmentCollection.findOne(query);

    if (!item) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    if (item.ownerId !== req.user.id && req.user.role !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to view this equipment's maintenance windows",
      });
    }

    res.status(200).json({
      success: true,
      data: item.maintenanceWindows,
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   POST /api/equipment/:id/maintenance-windows
   ──────────────────────────────────────── */
export async function createEquipmentMaintenanceWindow(req, res, next) {
  try {
    const { id } = req.params;
    const { startDate, endDate, reason } = req.body;

    if (!startDate || !endDate || !reason) {
      return res.status(400).json({
        success: false,
        message: "startDate, endDate, and reason are required",
      });
    }

    // Validate date format (YYYY-MM-DD)
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRegex.test(startDate) || !dateRegex.test(endDate)) {
      return res.status(400).json({
        success: false,
        message: "Dates must be in YYYY-MM-DD format",
      });
    }

    // Ensure start <= end
    if (new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({
        success: false,
        message: "startDate must be before or equal to endDate",
      });
    }

    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const existing = await equipmentCollection.findOne(query);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    if (existing.ownerId !== req.user.id && req.user.role !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to add maintenance windows for this equipment",
      });
    }

    // 409 Conflict: check if a CONFIRMED or ACTIVE booking overlaps the requested window
    const bookingsCollection = getCollection("bookings");
    const normalizedStart = normalizeDateString(startDate);
    const normalizedEnd = normalizeDateString(endDate);

    const { conflict } = await checkOverlap(
      normalizedStart,
      normalizedEnd,
      bookingsCollection,
      id,
      existing.maintenanceWindows
    );

    if (conflict) {
      return res.status(409).json({
        success: false,
        message:
          "Cannot create maintenance window: a CONFIRMED or ACTIVE booking overlaps the requested dates. Please choose different dates or cancel/complete the existing booking first.",
      });
    }

    // Append the new window
    const newWindow = {
      startDate,
      endDate,
      reason,
      createdBy: req.user.id,
      createdAt: new Date().toISOString(),
    };

    await equipmentCollection.updateOne(query, {
      $push: { maintenanceWindows: newWindow },
    });

    res.status(201).json({
      success: true,
      message: "Maintenance window added successfully",
      data: newWindow,
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   DELETE /api/equipment/:id/maintenance-windows/:windowId
   ──────────────────────────────────────── */
export async function deleteEquipmentMaintenanceWindow(req, res, next) {
  try {
    const { id, windowId } = req.params;

    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const existing = await equipmentCollection.findOne(query);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    if (existing.ownerId !== req.user.id && req.user.role !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to delete this maintenance window",
      });
    }

    await equipmentCollection.updateOne(query, {
      $pull: { maintenanceWindows: { _id: windowId } },
    });

    res.status(200).json({
      success: true,
      message: "Maintenance window removed successfully",
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   POST /api/equipment/:id/maintenance-logs
   ──────────────────────────────────────── */
export async function createEquipmentMaintenanceLog(req, res, next) {
  try {
    const { id } = req.params;
    const { operatingHours, serviceType, notes, performedBy } = req.body;

    if (operatingHours === undefined || operatingHours === null || operatingHours === "") {
      return res.status(400).json({
        success: false,
        message: "operatingHours are required",
      });
    }

    let query;
    try {
      query = { _id: new ObjectId(id) };
    } catch {
      return res.status(400).json({ success: false, message: "Invalid equipment ID format" });
    }

    const equipmentCollection = getCollection("equipment");
    const existing = await equipmentCollection.findOne(query);

    if (!existing) {
      return res.status(404).json({ success: false, message: "Equipment not found" });
    }

    if (existing.ownerId !== req.user.id && req.user.role !== "Admin") {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to add maintenance logs for this equipment",
      });
    }

    const newLog = {
      operatingHours: Number(operatingHours),
      serviceType,
      notes: notes || "",
      performedAt: new Date().toISOString().split("T")[0],
      performedBy: performedBy || req.user.id,
    };

    // Append the log
    await equipmentCollection.updateOne(query, { $push: { maintenanceLogs: newLog } });

    // Re-evaluate service due status
    await updateServiceDueStatus(equipmentCollection, existing, newLog);

    res.status(201).json({
      success: true,
      message: "Maintenance log recorded successfully",
      data: newLog,
    });
  } catch (err) {
    next(err);
  }
}

/* ──────────────────────────────────────── 
   Helper: updateServiceDueStatus
   ──────────────────────────────────────── */
async function updateServiceDueStatus(equipmentCollection, existing, _newLog) {
  let serviceStatus = "OK";

  if (existing.serviceIntervalHours !== null && existing.serviceIntervalHours > 0) {
    if (existing.operatingHours >= existing.serviceIntervalHours) {
      serviceStatus = "MAINTENANCE_DUE";
    }
  }

  await equipmentCollection.updateOne(
    { _id: existing._id },
    { $set: { serviceStatus } }
  );
}

/* ──────────────────────────────────────── 
   Hook export for overdue lifecycle job
   ──────────────────────────────────────── */
export const evaluateServiceDue = {
  onNewBookingOverdue: async function (
    equipmentId,
    { operatingHours, serviceIntervalHours } = {}
  ) {
    try {
      const equipmentCollection = getCollection("equipment");
      let query;
      try {
        query = { _id: new ObjectId(equipmentId) };
      } catch {
        return;
      }

      const existing = await equipmentCollection.findOne(query);
      if (!existing) return;

      let serviceStatus = "OK";

      if (serviceIntervalHours !== null && serviceIntervalHours > 0) {
        if (operatingHours >= serviceIntervalHours) {
          serviceStatus = "MAINTENANCE_DUE";
        }
      }

      await equipmentCollection.updateOne(
        { _id: existing._id },
        { $set: { serviceStatus } }
      );
    } catch (err) {
      console.error(`[evaluateServiceDue hook] Failed for ${equipmentId}:`, err.message);
    }
  },
};
