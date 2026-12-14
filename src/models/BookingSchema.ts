
import mongoose from "mongoose";
import { BookSchemaInterface } from "types";

const bookingSchema = new mongoose.Schema<BookSchemaInterface>(
  {
    doctor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Doctor",
      required: true,
    },
    paymentDetail: {
      type: mongoose.Schema.Types.Mixed,
    },
    paymentPlatform: { type: String },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    ticketPrice: { type: String, required: true },
    sessionId: { type: String, required: true, default: '' },
    status: {
      type: String,
      enum: ["pending", "approved", "cancelled"],
      default: "pending",
      required: true,
    },
    isPaid: {
      type: Boolean,
      default: false,
    },
    // ── Scheduling ────────────────────────────────────────────────────────
    // UTC instants. Older bookings (before scheduling existed) have none.
    appointmentStart: { type: Date },
    appointmentEnd: { type: Date },
    /** The doctor's IANA zone when the slot was chosen (for emails / .ics). */
    doctorTimezone: { type: String },
    /** The patient's IANA zone (from their browser) for emails. */
    patientTimezone: { type: String },
    /**
     * `${doctorId}|${startISO}` while this booking occupies its slot; removed
     * when it's cancelled or its hold lapses. The unique index below is what
     * makes double booking impossible.
     */
    slotKey: { type: String },
    /** Unpaid checkout keeps the slot until this time. */
    holdExpiresAt: { type: Date },
    /** Paid, but its time was lost (late payment, slot taken): patient must pick one. */
    needsReschedule: { type: Boolean, default: false },
    rescheduleCount: { type: Number, default: 0 },
    cancelledAt: { type: Date },
    cancelledBy: { type: String, enum: ['patient', 'doctor', 'system'] },
    cancelReason: { type: String, maxLength: 300 },
    confirmedAt: { type: Date },
    reminders: {
      dayBeforeAt: { type: Date },
      hourBeforeAt: { type: Date },
    },
    // ── Pricing and refunds ───────────────────────────────────────────────
    /**
     * How the price was made when checkout started (USD cents). Bookings made
     * before pricing existed have none and use `ticketPrice`.
     * patientPriceCents = doctorPriceCents + feeCents. Never sent to patients.
     */
    pricing: {
      doctorPriceCents: { type: Number },
      feeRate: { type: Number },
      feeCents: { type: Number },
      patientPriceCents: { type: Number },
      policyVersion: { type: String },
      policyAcceptedAt: { type: Date },
    },
    /** Facts from the payment processor, read when payment is confirmed. */
    payment: {
      paymentIntentId: { type: String },
      transactionId: { type: String },
      /** The processor's fee in USD cents. */
      processorFeeCents: { type: Number },
      processorFeeSource: { type: String, enum: ['actual', 'estimate'] },
    },
    /** Latest refund, for the patient's and doctor's screens (details in the Refund collection). */
    refund: {
      status: { type: String, enum: ['pending', 'processing', 'succeeded', 'failed', 'cancelled'] },
      percent: { type: Number },
      amount: { type: Number },
      currency: { type: String },
      usdCents: { type: Number },
      reason: { type: String },
      updatedAt: { type: Date },
    },
  },
  { timestamps: true }
);

bookingSchema.index(
  { slotKey: 1 },
  { unique: true, partialFilterExpression: { slotKey: { $type: 'string' } } }
);
// Reminder sweep and availability lookups.
bookingSchema.index({ status: 1, isPaid: 1, appointmentStart: 1 });
bookingSchema.index({ doctor: 1, appointmentStart: 1 });
bookingSchema.index({ user: 1, appointmentStart: 1 });

export default mongoose.model("Booking", bookingSchema);