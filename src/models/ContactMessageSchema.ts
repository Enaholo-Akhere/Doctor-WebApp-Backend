import mongoose, { InferSchemaType } from 'mongoose';
import { CONTACT_STATUSES, CONTACT_TOPICS } from 'config/contact';

/** A message sent through the Contact page. Admins work through them on the Inbox page. */
const ContactMessageSchema = new mongoose.Schema(
    {
        /** Short reference shown to the sender, e.g. CC-7KQ2MD. */
        ref: { type: String, required: true, unique: true },
        name: { type: String, required: true, trim: true, maxlength: 80 },
        email: { type: String, required: true, trim: true, lowercase: true, maxlength: 200 },
        topic: { type: String, enum: CONTACT_TOPICS, required: true },
        bookingRef: { type: String, trim: true, maxlength: 40 },
        message: { type: String, required: true, maxlength: 3000 },
        status: { type: String, enum: CONTACT_STATUSES, default: 'new', index: true },
        /** Internal note from the admin who handled it (never sent to the sender). */
        note: { type: String, maxlength: 1000 },
        handledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        resolvedAt: Date,
        /** Whether the support inbox email went out (the message is kept either way). */
        notified: { type: Boolean, default: false },
        userAgent: { type: String, maxlength: 300 },
    },
    { timestamps: true }
);

ContactMessageSchema.index({ createdAt: -1 });
ContactMessageSchema.index({ email: 1, createdAt: -1 });

export type ContactMessageDoc = InferSchemaType<typeof ContactMessageSchema>;
export default mongoose.model('ContactMessage', ContactMessageSchema);
