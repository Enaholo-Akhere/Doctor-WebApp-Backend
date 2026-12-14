import mongoose from "mongoose";
import { DoctorSchemaInterface } from "types";
import { uniqueDoctorSlug } from "@utils/doctorSlug";
import { DOCUMENT_KINDS } from "config/verification";


const DoctorSchema = new mongoose.Schema<DoctorSchemaInterface>({
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  name: { type: String, required: true },
  // Public profile URL: /doctors/<slug>. Set on save; see uniqueDoctorSlug.
  slug: { type: String, unique: true, sparse: true },
  verified: { type: Boolean, default: false },
  phone: { type: String },
  photo: {
    imageUrl: {
      type: String,
      required: true,
    },
    publicId: {
      type: String,
      required: true,
    },
  },
  ticketPrice: { type: Number },
  /** The cancellation and payout policy version the doctor has read (see config/refunds). */
  policyAcknowledgedVersion: { type: String },
  policyAcknowledgedAt: { type: Date },
  role: {
    type: String,
    enum: ["doctor", "admin"],
    default: "doctor",
  },
  id: { type: String },
  refreshedToken: { type: String },
  // Fields for doctors only
  specialization: { type: String },
  qualifications: { type: [{ degree: String, university: String, startDate: String, endDate: String }], default: [] },

  experiences: {
    type: [{ hospital: String, position: String, startDate: String, endDate: String }],
    default: []
  },

  bio: { type: String, maxLength: 50 },
  about: { type: String },
  timeSlots: { type: [{ startingTime: String, endingTime: String, day: String }], default: [] },
  /** IANA zone the weekly hours above are in, e.g. "Africa/Lagos". */
  timezone: { type: String },
  /** Appointment length in minutes. */
  slotDuration: { type: Number, enum: [15, 20, 30, 45, 60], default: 30 },
  reviews: [{ type: mongoose.Types.ObjectId, ref: "Review" }],
  averageRating: {
    type: Number,
    default: 0,
  },
  totalRating: {
    type: Number,
    default: 0,
  },
  isApproved: {
    type: String,
    enum: ["pending", "approved", "cancelled"],
    default: "pending",
  },
  gender: { type: String, enum: ['male', 'female', 'other'] },
  // Verification documents, stored privately on Cloudinary ("authenticated"
  // delivery). Never sent by public endpoints; admins view them via
  // short-lived signed links.
  verificationDocuments: {
    type: [{
      kind: { type: String, enum: DOCUMENT_KINDS, required: true },
      publicId: { type: String, required: true },
      resourceType: { type: String, enum: ["image", "raw"], required: true },
      format: { type: String },
      originalName: { type: String },
      size: { type: Number },
      expiresAt: { type: Date },
      status: { type: String, enum: ["pending", "accepted", "rejected"], default: "pending" },
      reviewNote: { type: String, maxLength: 500 },
      uploadedAt: { type: Date, default: Date.now },
    }],
    default: [],
  },
  // Last admin decision on isApproved, shown to the doctor.
  approvalReview: {
    reviewedAt: { type: Date },
    reviewedBy: { type: mongoose.Types.ObjectId, ref: "User" },
    note: { type: String, maxLength: 500 },
  },
  licenceReminderSentAt: { type: Date },
  // Soft delete by an admin: the account can't log in, is hidden from the
  // public site and admin lists by default, and can be restored.
  deletedAt: { type: Date, default: null },
  deletedBy: { type: mongoose.Types.ObjectId, ref: "User" },
  appointments: [{ type: mongoose.Types.ObjectId, ref: "Booking" }],
  // Where monthly payouts are sent. Never returned unless a query asks for
  // "+payoutAccount"; the account number is stored encrypted (utils/fieldCrypto).
  payoutAccount: {
    type: new mongoose.Schema({
      country: { type: String, maxLength: 2 },
      currency: { type: String, maxLength: 3 },
      bankName: { type: String, maxLength: 120 },
      accountName: { type: String, maxLength: 120 },
      accountNumberEnc: { type: String },
      accountLast4: { type: String, maxLength: 4 },
      /** Sort code, routing number, SWIFT/BIC or branch code, if the bank needs one. */
      routingCode: { type: String, maxLength: 40 },
      updatedAt: { type: Date },
    }, { _id: false }),
    select: false,
  },
}, { timestamps: true });

// New doctors get a slug at sign-up. Profile edits go through
// findByIdAndUpdate, which skips this hook, so updateDoctorService sets it there.
DoctorSchema.pre("save", async function () {
  if (this.slug && !this.isModified("name") && !this.isModified("specialization")) return;
  this.slug = await uniqueDoctorSlug(this.constructor as mongoose.Model<any>, this.name, this.specialization, this._id);
});

export default mongoose.model("Doctor", DoctorSchema);
