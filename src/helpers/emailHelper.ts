import nodemailer from 'nodemailer';
import crypto from 'node:crypto';
import dns from 'node:dns';
import config from '../config';
import { errorLogger, logger } from '../shared/logger';
import { ISendEmail } from '../types/email';

try {
  dns.setDefaultResultOrder('ipv4first');
} catch (_) {}

const useResend = Boolean(config.email.resendApiKey);
const isSecure = Number(config.email.port) === 465;

const transporter = useResend
  ? null
  : nodemailer.createTransport({
      host: config.email.host || 'smtp.gmail.com',
      port: Number(config.email.port) || 465,
      secure: isSecure,
      auth: {
        user: config.email.user,
        pass: config.email.pass,
      },
      lookup: (hostname: string, options: any, callback: any) => {
        const cb = typeof options === 'function' ? options : callback;
        dns.lookup(hostname, { family: 4 }, cb);
      },
      tls: {
        rejectUnauthorized: false,
        servername: config.email.host || 'smtp.gmail.com',
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    } as any);

if (useResend) {
  logger.info(
    `[EMAIL] Resend HTTPS API configured (from: ${config.email.resendFrom}, replyTo: ${config.email.replyTo})`,
  );
} else if (transporter) {
  transporter.verify((error) => {
    if (error) {
      errorLogger.error(
        `[EMAIL] SMTP configuration verification failed: ${error.message}`,
      );
    } else {
      logger.info('[EMAIL] SMTP Server is ready to send messages');
    }
  });
}

const sendViaResend = async (values: ISendEmail) => {
  const fromAddress = `"${config.branding.projectName}" <${config.email.resendFrom}>`;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.email.resendApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromAddress,
      to: [values.to],
      reply_to: config.email.replyTo,
      subject: values.subject,
      ...(values.html ? { html: values.html } : {}),
      ...(values.text ? { text: values.text } : {}),
      headers: {
        'X-Entity-Ref-ID': crypto.randomUUID(),
      },
    }),
  });

  const body = (await response.json().catch(() => ({}))) as {
    id?: string;
    message?: string;
    name?: string;
  };

  if (!response.ok) {
    throw new Error(
      body.message || `Resend API error (${response.status})`,
    );
  }

  logger.info(
    `[EMAIL] Resend mail sent successfully to ${values.to} (id: ${body.id ?? 'unknown'})`,
  );
};

const sendEmail = async (values: ISendEmail) => {
  try {
    if (useResend) {
      await sendViaResend(values);
      return;
    }

    if (!transporter) {
      throw new Error('Email transporter is not initialized');
    }

    const info = await transporter.sendMail({
      from: `"${config.branding.projectName}" <${config.email.from}>`,
      to: values.to,
      replyTo: config.email.replyTo || config.email.from,
      subject: values.subject,
      text: values.text,
      html: values.html,
      envelope: {
        from: config.email.from,
        to: values.to,
      },
      headers: {
        'X-Priority': '1',
        Importance: 'high',
        Priority: 'urgent',
        'X-Mailer': 'Closeté Mailer',
        'X-Entity-Ref-ID': crypto.randomUUID(),
      },
    });

    logger.info(`[EMAIL] Mail sent successfully to ${values.to}`, info.accepted);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errorLogger.error(`[EMAIL] Delivery failed to ${values.to}: ${message}`, error);
    throw error;
  }
};

export const emailHelper = {
  sendEmail,
};
