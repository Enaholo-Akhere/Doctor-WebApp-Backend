import { SayItEvent, SayItPayment, SayItProfile, SayItThread } from './sayit.models';

const PLUS = ['plus7', 'plus30'];

/**
 * Where people drop off, for the admin Revenue page. Two funnels over the last
 * `days` days:
 * - senders: link visits, then the chats started in that window and how far each got;
 * - link owners: people who made a link in that window and how far each got.
 * Counts only: no names, IPs or messages.
 */
export const growthFunnel = async (days: number, now = new Date()) => {
    const since = new Date(now.getTime() - days * 86_400_000);

    const [visits, shares, chats] = await Promise.all([
        SayItEvent.countDocuments({ type: 'view', at: { $gte: since } }),
        SayItEvent.countDocuments({ type: 'share', at: { $gte: since } }),
        SayItThread.find({ createdAt: { $gte: since } }).select('_id senderOutAt').lean(),
    ]);
    const outChats = chats.filter((t) => t.senderOutAt).map((t) => t._id);
    const [unlockTried, unlockPaid] = await Promise.all([
        SayItPayment.distinct('thread', { product: 'unlock', thread: { $in: outChats } }),
        SayItPayment.distinct('thread', { product: 'unlock', status: 'paid', thread: { $in: outChats } }),
    ]);

    const joined = await SayItProfile.find({ createdAt: { $gte: since } }).select('_id lastSharedAt').lean();
    const ids = joined.map((p) => p._id);
    const [received, ranOut, plusTried, plusPaid] = await Promise.all([
        SayItThread.distinct('owner', { owner: { $in: ids } }),
        SayItThread.distinct('owner', { owner: { $in: ids }, ownerOutAt: { $ne: null } }),
        SayItPayment.distinct('profile', { product: { $in: PLUS }, profile: { $in: ids } }),
        SayItPayment.distinct('profile', { product: { $in: PLUS }, status: 'paid', profile: { $in: ids } }),
    ]);

    return {
        days,
        shares,
        senders: [
            { key: 'visits', label: 'Opened a friend’s link', n: visits },
            { key: 'chats', label: 'Sent a message', n: chats.length },
            { key: 'out', label: 'Used both free messages', n: outChats.length },
            { key: 'checkout', label: 'Started a ₦200 unlock', n: unlockTried.length },
            { key: 'paid', label: 'Paid to unlock', n: unlockPaid.length },
        ],
        owners: [
            { key: 'joined', label: 'Made a link', n: joined.length },
            { key: 'shared', label: 'Shared their link', n: joined.filter((p) => p.lastSharedAt).length },
            { key: 'received', label: 'Got a message', n: received.length },
            { key: 'out', label: 'Used both free replies', n: ranOut.length },
            { key: 'checkout', label: 'Started a Plus checkout', n: plusTried.length },
            { key: 'paid', label: 'Bought Plus', n: plusPaid.length },
        ],
    };
};
