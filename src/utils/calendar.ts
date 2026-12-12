import { DateTime } from 'luxon';

/**
 * Calendar helpers: an RFC 5545 .ics event and a Google Calendar link for an
 * appointment. Times are written in UTC ("Z"), which every calendar app
 * converts to the viewer's zone.
 */

export interface CalendarEvent {
    uid: string;
    start: Date;
    end: Date;
    title: string;
    description: string;
    url?: string;
    /** Bump on every change so calendars replace the old event. */
    sequence?: number;
    cancelled?: boolean;
}

const icsDate = (d: Date) => DateTime.fromJSDate(d, { zone: 'utc' }).toFormat("yyyyLLdd'T'HHmmss'Z'");

/** Escape text per RFC 5545 §3.3.11. */
const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** Fold lines longer than 75 octets (RFC 5545 §3.1). */
const fold = (line: string) => {
    const out: string[] = [];
    let rest = line;
    while (Buffer.byteLength(rest, 'utf8') > 75) {
        let cut = 75;
        while (Buffer.byteLength(rest.slice(0, cut), 'utf8') > 75) cut--;
        out.push(rest.slice(0, cut));
        rest = ' ' + rest.slice(cut);
    }
    out.push(rest);
    return out.join('\r\n');
};

export const buildIcs = (e: CalendarEvent, now = new Date()) =>
    [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//CareConnect//Appointments//EN',
        'CALSCALE:GREGORIAN',
        `METHOD:${e.cancelled ? 'CANCEL' : 'PUBLISH'}`,
        'BEGIN:VEVENT',
        `UID:${e.uid}`,
        `SEQUENCE:${e.sequence ?? 0}`,
        `DTSTAMP:${icsDate(now)}`,
        `DTSTART:${icsDate(e.start)}`,
        `DTEND:${icsDate(e.end)}`,
        `SUMMARY:${esc(e.title)}`,
        `DESCRIPTION:${esc(e.description)}`,
        ...(e.url ? [`URL:${e.url}`] : []),
        `STATUS:${e.cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
        ...(e.cancelled
            ? []
            : ['BEGIN:VALARM', 'TRIGGER:-PT15M', 'ACTION:DISPLAY', `DESCRIPTION:${esc(e.title)}`, 'END:VALARM']),
        'END:VEVENT',
        'END:VCALENDAR',
    ]
        .map(fold)
        .join('\r\n') + '\r\n';

export const googleCalendarUrl = (e: CalendarEvent) => {
    const q = new URLSearchParams({
        action: 'TEMPLATE',
        text: e.title,
        dates: `${icsDate(e.start)}/${icsDate(e.end)}`,
        details: e.url ? `${e.description}\n\n${e.url}` : e.description,
    });
    return `https://calendar.google.com/calendar/render?${q.toString()}`;
};

/** "Monday, 14 December 2026 at 9:00 AM (Africa/Lagos)" in the given zone. */
export const formatAppointment = (d: Date, zone = 'UTC') => {
    const dt = DateTime.fromJSDate(d).setZone(zone);
    const z = dt.isValid ? dt : DateTime.fromJSDate(d).setZone('UTC');
    return `${z.toFormat("cccc, d LLLL yyyy 'at' h:mm a")} (${(z.zoneName ?? 'UTC').replace(/_/g, ' ')})`;
};
