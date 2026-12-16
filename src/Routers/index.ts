import authRoutes from 'Routers/auth';
import userRoutes from 'Routers/users';
import doctorRoutes from 'Routers/doctors';
import reviewRoutes from './review';
import bookingRoutes from './booking';
import chatRoutes from './chat';
import pushRoutes from './push';
import consultationRoutes from './consultations';
import aiChatRoutes from 'ai-chat/aiChat.routes';
import adminRoutes from './admin';
import adminPayoutRoutes from './adminPayouts';
import adminRefundRoutes from './adminRefunds';
import fileRoutes from './files';
import contactRoutes from './contact';
import adminContactRoutes from './adminContact';
import gameRoutes from 'games/games.routes';
import { adminSayItRoutes, sayItRoutes } from 'sayit/sayit.routes';
import { adminMarketingRoutes, publicMarketingRoutes } from 'marketing/marketing.routes';

import express from 'express'

const router = express.Router()

router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/doctors', doctorRoutes);
router.use('/reviews', reviewRoutes);
router.use('/bookings', bookingRoutes);
router.use('/chat', chatRoutes);
router.use('/push', pushRoutes);
router.use('/consultations', consultationRoutes);
router.use('/ai-chat', aiChatRoutes);
router.use('/contact', contactRoutes);
router.use('/admin/contact-messages', adminContactRoutes);
router.use('/admin/marketing', adminMarketingRoutes);
router.use('/admin/sayit', adminSayItRoutes);
router.use('/marketing', publicMarketingRoutes);
router.use('/admin/payouts', adminPayoutRoutes);
router.use('/admin', adminRefundRoutes);
router.use('/admin', adminRoutes);
router.use('/files', fileRoutes);
router.use('/games', gameRoutes);
router.use('/sayit', sayItRoutes);

export default router;