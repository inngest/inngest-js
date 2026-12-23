import { Resend } from "resend";

export async function sendEmail({
  to,
  subject,
  html,
}: {
  to: string;
  subject: string;
  html: string;
}) {
  const from = process.env.RESEND_FROM_EMAIL;
  if (!from) {
    throw new Error("RESEND_FROM_EMAIL is required to send email");
  }

  const resend = new Resend(process.env.RESEND_API_KEY);
  return resend.emails.send({
    from,
    to,
    subject,
    html,
  });
}
