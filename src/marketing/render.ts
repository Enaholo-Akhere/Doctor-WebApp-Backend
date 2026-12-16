import crypto from 'crypto';
import sanitizeHtml from 'sanitize-html';
import { MARKETING } from 'config/marketing';

/**
 * Turns a campaign into the email one person receives: their name filled in,
 * links tracked, an open pixel, and a footer with the unsubscribe link and
 * postal address that the law requires.
 */

/** What the editor may produce. Scripts, forms and styles from outside never get through. */
export const sanitizeCampaignHtml = (html: string) =>
    sanitizeHtml(html, {
        allowedTags: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'blockquote', 'img', 'hr', 'span', 'div'],
        allowedAttributes: {
            a: ['href', 'target', 'rel'],
            img: ['src', 'alt', 'width', 'height'],
            '*': ['style', 'class'],
        },
        allowedSchemes: ['https', 'http', 'mailto', 'tel'],
        allowedStyles: {
            '*': {
                color: [/^#[0-9a-f]{3,8}$/i, /^rgb\([\d\s,%.]+\)$/i],
                'background-color': [/^#[0-9a-f]{3,8}$/i, /^rgb\([\d\s,%.]+\)$/i],
                'text-align': [/^(left|right|center|justify)$/],
                'font-weight': [/^\d{3}$|^bold$/],
            },
        },
    });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export type MergeData = { name?: string; email: string };

/** {{first_name}}, {{name}}, {{email}}; "there" when a name is missing. Values are HTML-escaped. */
export const mergeTags = (text: string, d: MergeData, { html = true } = {}) => {
    const name = (d.name || '').trim();
    const values: Record<string, string> = {
        first_name: name.split(/\s+/)[0] || 'there',
        name: name || 'there',
        email: d.email,
    };
    return text.replace(/\{\{\s*(first_name|name|email)\s*\}\}/g, (_, k: string) => (html ? esc(values[k]) : values[k]));
};

const api = () => `${MARKETING.clientUrl()}/api/v1/marketing`;

export const signLink = (sendId: string, url: string) =>
    crypto.createHmac('sha256', MARKETING.linkSecret()).update(`${sendId}|${url}`).digest('base64url').slice(0, 22);

export const verifyLink = (sendId: string, url: string, sig: string) => {
    const expected = signLink(sendId, url);
    return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
};

export const unsubscribeUrl = (token: string, sendId?: string) =>
    `${MARKETING.clientUrl()}/unsubscribe?t=${token}${sendId ? `&c=${sendId}` : ''}`;

/** The RFC 8058 one-click endpoint Gmail and Yahoo call from their own "Unsubscribe" button. */
export const oneClickUrl = (token: string, sendId?: string) => `${api()}/unsubscribe/${token}${sendId ? `?c=${sendId}` : ''}`;

const trackLinks = (html: string, sendId: string) =>
    html.replace(/href="(https?:\/\/[^"]+)"/g, (_, raw: string) => {
        const url = raw.replace(/&amp;/g, '&');
        return `href="${api()}/t/c/${sendId}?u=${encodeURIComponent(url)}&s=${signLink(sendId, url)}"`;
    });

export const renderEmail = ({
    campaign,
    to,
    token,
    sendId,
    track = true,
}: {
    campaign: { subject: string; preheader?: string; html: string };
    to: MergeData;
    token: string;
    sendId?: string;
    track?: boolean;
}) => {
    const unsub = unsubscribeUrl(token, sendId);
    let body = mergeTags(sanitizeCampaignHtml(campaign.html), to);
    if (track && sendId) body = trackLinks(body, sendId);
    const address = MARKETING.postalAddress();
    const preheader = campaign.preheader ? mergeTags(campaign.preheader, to) : '';

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(mergeTags(campaign.subject, to, { html: false }))}</title>
</head>
<body style="margin:0;padding:0;background:#f5f4f1;font-family:Arial,Helvetica,sans-serif;color:#1b1a1e;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f4f1;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;">
<tr><td style="background:#0c8075;padding:20px 28px;color:#ffffff;font-size:20px;font-weight:bold;">CareConnect</td></tr>
<tr><td style="padding:28px;font-size:16px;line-height:1.6;color:#1b1a1e;">${body}</td></tr>
<tr><td style="padding:20px 28px;border-top:1px solid #eef2f1;font-size:12px;line-height:1.6;color:#6b7280;">
You're receiving this because you signed up for updates from CareConnect.<br />
<a href="${unsub}" style="color:#0b6f67;">Unsubscribe</a>${address ? `<br />${esc(address)}` : ''}
</td></tr>
</table>
</td></tr>
</table>
${track && sendId ? `<img src="${api()}/t/o/${sendId}.gif" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px;" />` : ''}
</body>
</html>`;

    const text = `${sanitizeHtml(mergeTags(campaign.html, to, { html: false }).replace(/<\/(p|h[1-3]|li|div)>/g, '\n').replace(/<br\s*\/?>/g, '\n'), {
        allowedTags: [],
        allowedAttributes: {},
    })
        .replace(/\n{3,}/g, '\n\n')
        .trim()}\n\n—\nUnsubscribe: ${unsub}${address ? `\n${address}` : ''}`;

    return {
        subject: mergeTags(campaign.subject, to, { html: false }),
        html,
        text,
        headers: {
            'List-Unsubscribe': `<${oneClickUrl(token, sendId)}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
    };
};
