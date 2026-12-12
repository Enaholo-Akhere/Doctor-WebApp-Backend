/**
 * One email layout for appointment reminders, reschedules and cancellations,
 * matching the existing booking-confirmation emails (teal header, detail rows).
 */

const escapeHtml = (s: unknown) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface AppointmentEmail {
    heading: string;
    subheading: string;
    greetingName: string;
    intro: string;
    rows: { label: string; value: string }[];
    cta?: { label: string; url: string };
    secondaryCta?: { label: string; url: string };
    note?: string;
    icon?: string;
}

export const appointmentTemplate = (e: AppointmentEmail) => {
    const year = new Date().getFullYear();
    const rows = e.rows
        .map(
            (r, i) => `
          <tr>
            <td style="padding:14px 0;${i < e.rows.length - 1 ? ' border-bottom:1px solid #f1f5f9;' : ''}">
              <p style="margin:0 0 3px; font-size:10px; text-transform:uppercase; letter-spacing:0.1em; font-weight:700; color:#94a3b8;">${escapeHtml(r.label)}</p>
              <p style="margin:0; font-size:14px; font-weight:600; color:#1e293b;">${escapeHtml(r.value)}</p>
            </td>
          </tr>`
        )
        .join('');
    const button = (c: { label: string; url: string }, primary: boolean) => `
            <a href="${escapeHtml(c.url)}" style="display:inline-block; margin:0 6px 10px; padding:12px 24px; border-radius:8px; font-size:14px; font-weight:600; text-decoration:none; ${
                primary ? 'background:#0d9488; color:#ffffff;' : 'background:#ffffff; color:#0f766e; border:1px solid #99f6e4;'
            }">${escapeHtml(c.label)}</a>`;

    return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(e.heading)} – CareConnect</title>
</head>
<body style="margin:0; padding:0; background-color:#f0fdf9; font-family: Arial, Helvetica, sans-serif;">
  <table align="center" cellpadding="0" cellspacing="0" width="100%" style="max-width:600px; background-color:#ffffff; margin:40px auto; border-radius:8px; overflow:hidden; border:1px solid #e2e8f0;">
    <tr>
      <td style="background: linear-gradient(160deg, #0d9488 0%, #0f766e 100%); text-align:center; padding:36px 24px;">
        <p style="margin:0 0 16px; color:#ffffff; font-size:20px; font-family:Georgia, serif; letter-spacing:0.04em;">CareConnect</p>
        <p style="margin:0 0 12px; font-size:32px;">${e.icon ?? '🗓️'}</p>
        <h1 style="margin:0 0 6px; color:#ffffff; font-size:24px; font-weight:600; font-family:Georgia, serif;">${escapeHtml(e.heading)}</h1>
        <p style="margin:0; color:#99f6e4; font-size:13px;">${escapeHtml(e.subheading)}</p>
      </td>
    </tr>
    <tr>
      <td style="padding:32px 30px; color:#334155; font-size:15px; line-height:1.6;">
        <p style="margin:0 0 6px;">Hi <strong>${escapeHtml(e.greetingName)}</strong>,</p>
        <p style="margin:0 0 24px; font-size:14px; color:#64748b;">${escapeHtml(e.intro)}</p>
        <table cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:24px;">${rows}
        </table>
        ${
            e.cta || e.secondaryCta
                ? `<div style="text-align:center; margin:8px 0 20px;">${e.cta ? button(e.cta, true) : ''}${e.secondaryCta ? button(e.secondaryCta, false) : ''}</div>`
                : ''
        }
        ${
            e.note
                ? `<table cellpadding="0" cellspacing="0" width="100%" style="background:#f0fdf9; border:1px solid #ccfbf1; border-radius:10px;">
          <tr><td style="padding:14px 16px; font-size:12px; color:#475569; line-height:1.7;">${escapeHtml(e.note)}</td></tr>
        </table>`
                : ''
        }
      </td>
    </tr>
    <tr>
      <td style="background:#f8fafc; text-align:center; padding:18px; font-size:11px; color:#94a3b8;">
        © ${year} CareConnect. You're receiving this because you have an appointment on CareConnect.
      </td>
    </tr>
  </table>
</body>
</html>`;
};
