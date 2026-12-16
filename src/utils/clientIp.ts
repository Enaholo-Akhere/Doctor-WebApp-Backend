import { Request } from 'express';

/**
 * The visitor's own IP address. The game site (and Say It) reach the API
 * through a Netlify proxy, so req.ip (the last hop) would be Netlify's server
 * for every visitor; the first X-Forwarded-For entry is the visitor, as in the payment and
 * geolocation controllers. Someone calling the API directly can fake this
 * header, so it identifies senders for rate limits and blocks, not as proof.
 */
export const clientIp = (req: Request) => {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    return (first || req.ip || req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '').slice(0, 64);
};
