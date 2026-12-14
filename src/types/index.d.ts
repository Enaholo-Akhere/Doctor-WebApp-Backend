
import { ReactNode } from 'react';

export interface UserSchemaInterface {
    deletedAt?: Date | null;
    deletedBy?: mongoose.Types.ObjectId;
    email: string;
    password: string;
    name: string;
    phone: string;
    photo?: { imageUrl: string | undefined, publicId: string | undefined };
    role: "patient" | "doctor";
    gender: "male" | "female" | "other";
    bloodType: string;
    dateOfBirth?: Date;
    address?: string;
    heightCm?: number;
    weightKg?: number;
    genotype?: "AA" | "AS" | "AC" | "SS" | "SC" | "CC";
    allergies?: string[];
    chronicConditions?: string[];
    medications?: string[];
    emergencyContact?: { name?: string; relationship?: string; phone?: string };
    appointments: mongoose.ObjectId
    verified: boolean;
    id: mongoose.ObjectId;
    refreshedToken: string;

}

export interface ReviewSchemaInterface {
    doctor: mongoose.ObjectId;
    user: mongoose.ObjectId;
    reviewText: string;
    rating: number
}
interface qualifications {
    degree: string;
    university: string;
    startDate: string;
    endDate: string;
}
export interface experiences {
    hospital: string;
    position: string;
    startDate: string;
    endDate: string;
}

export interface timeSlots {
    startingTime: string;
    endingTime: string;
    day: string;
}
export interface VerificationDocument {
    _id: mongoose.Types.ObjectId;
    kind: import('config/verification').DocumentKind;
    publicId: string;
    resourceType: 'image' | 'raw';
    format?: string;
    originalName?: string;
    size?: number;
    expiresAt?: Date;
    status: 'pending' | 'accepted' | 'rejected';
    reviewNote?: string;
    uploadedAt: Date;
}

export interface DoctorSchemaInterface {
    deletedAt?: Date | null;
    deletedBy?: mongoose.Types.ObjectId;
    id: mongoose.ObjectId
    email: string;
    password: string;
    name: string;
    slug?: string;
    verificationDocuments?: VerificationDocument[];
    approvalReview?: { reviewedAt?: Date; reviewedBy?: mongoose.Types.ObjectId; note?: string };
    licenceReminderSentAt?: Date;
    phone: string;
    gender: "male" | "female" | "other";
    photo?: { imageUrl: string | undefined, publicId: string | undefined };
    ticketPrice: number;
    policyAcknowledgedVersion?: string;
    policyAcknowledgedAt?: Date;
    role: string;
    specialization: string;
    qualifications: qualifications[];
    bio: string;
    about: string;
    timeSlots: timeSlots[];
    timezone?: string;
    slotDuration?: number;
    payoutAccount?: {
        country?: string;
        currency?: string;
        bankName?: string;
        accountName?: string;
        accountNumberEnc?: string;
        accountLast4?: string;
        routingCode?: string;
        updatedAt?: Date;
    };
    experiences: experiences[];
    reviews: mongoose.ObjectId[]
    averageRating: number;
    totalRating: number;
    isApproved: "pending" | "approved" | "cancelled";
    appointments: mongoose.ObjectId[];
    verified: boolean;
    photo?: { imageUrl: string | undefined, publicId: string | undefined };
    refreshedToken: string;

}
export interface paymentDetailInterface {
    baseAmount: number;
    baseCurrency: string;
    customerCurrency: string;
    exchangeRate: number;
    ipAddress: string;
    amountPaid: number
}
export interface BookingPricing {
    doctorPriceCents?: number;
    feeRate?: number;
    feeCents?: number;
    patientPriceCents?: number;
    policyVersion?: string;
    policyAcceptedAt?: Date;
}
export interface BookingPaymentFacts {
    paymentIntentId?: string;
    transactionId?: string;
    processorFeeCents?: number;
    processorFeeSource?: 'actual' | 'estimate';
}
export interface BookingRefundSummary {
    status?: 'pending' | 'processing' | 'succeeded' | 'failed' | 'cancelled';
    percent?: number;
    amount?: number;
    currency?: string;
    usdCents?: number;
    reason?: string;
    updatedAt?: Date;
}
export interface BookSchemaInterface {
    doctor: mongoose.ObjectId;
    user: mongoose.ObjectId;
    ticketPrice: string;
    appointmentStart?: Date;
    appointmentEnd?: Date;
    doctorTimezone?: string;
    patientTimezone?: string;
    slotKey?: string;
    holdExpiresAt?: Date;
    needsReschedule?: boolean;
    rescheduleCount?: number;
    cancelledAt?: Date;
    cancelledBy?: 'patient' | 'doctor' | 'system';
    cancelReason?: string;
    confirmedAt?: Date;
    reminders?: { dayBeforeAt?: Date; hourBeforeAt?: Date };
    pricing?: BookingPricing;
    payment?: BookingPaymentFacts;
    refund?: BookingRefundSummary;
    status: string;
    isPaid: boolean;
    createdAt: Date;
    sessionId: string;
    updatedAt: Date;
    paymentPlatform: string;
    paymentDetail: paymentDetailInterface;
}

export interface ReviewBodyInterface { doctor: string, user: string }

export { createUserInputType, loginUserInputType, editUserInputType as editUser } from './../zod-schema/zod.user.schema';


export interface decodedData {
    name: string;
    email: string;
    _id: string;
}

export interface mailOptions {
    from: string;
    to: string;
    subject: string;
    html: string;
};

export interface emailUrlAndName {
    name: string;
    url: string;
};

export interface forgotPassword {
    serial: number;
    reset_token: string;
    email: string;
}


export interface resetPasswordInterface {
    decoded: decodedData;
    message: string;
    expired: boolean;
}

export interface messageMeInterface {
    email: string;
    name: string;
    message: string;
    subject: string;
}

export interface decodedDataInterface {
    name: string;
    email: string;
    id: string;
}

export interface BookingCompleteInterface {
    doctorName: string;
    patientName: string;
    patientEmail: string;
    doctorEmail: string;
    ticketPrice: string | number;
    bookingRef: string;
    bookedOn: string;
    /** Human-readable appointment time in the recipient's zone. */
    appointmentTime?: string;
    paymentDetail?: Partial<paymentDetailInterface>;
}
