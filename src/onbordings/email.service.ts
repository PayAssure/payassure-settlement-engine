import { Injectable, Logger } from '@nestjs/common';
import { passwordResetEmailTemplate, paymentSecretEmailTemplate } from './email-templates';

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);

  private async createTransport() {
    const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = process.env;
    if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
      throw new Error('SMTP_HOST, SMTP_USER and SMTP_PASS are required');
    }

    const nodemailer = await import('nodemailer');
    return {
      transporter: nodemailer.createTransport({
        host: SMTP_HOST,
        port: Number(SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === 'true',
        auth: { user: SMTP_USER, pass: SMTP_PASS },
      }),
      from: SMTP_FROM || `PayAssure <${SMTP_USER}>`,
    };
  }

  private logSmtpConfiguration(emailType: string, from: string, to: string): void {
    this.logger.log(
      `${emailType} SMTP configuration: ${JSON.stringify({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === 'true',
        user: '[REDACTED]',
        password: '[REDACTED]',
        from,
        to,
      })}`,
    );
  }

  async sendPaymentSecretEmail(data: {
    email: string;
    name: string;
    paymentSecret: string;
    expiresAt: string;
  }, context: 'registration' | 'resend' = 'registration'): Promise<void> {
    const { transporter, from } = await this.createTransport();

    this.logSmtpConfiguration('Payment secret email', from, data.email);

    await transporter.sendMail({
      from,
      to: data.email,
      subject: context === 'resend' ? 'Your PayAssure payment activation secret' : 'PayAssure registration successful',
      html: paymentSecretEmailTemplate(data, context),
    });

    this.logger.log(`Payment secret email sent to ${data.email}`);
  }

  async sendPasswordResetEmail(data: { email: string; username: string; otp: string; expiresAt: string }): Promise<void> {
    const { transporter, from } = await this.createTransport();

    await transporter.sendMail({
      from,
      to: data.email,
      subject: 'PayAssure password reset',
      html: passwordResetEmailTemplate(data),
    });

    this.logger.log(`Password reset email sent to ${data.email}`);
  }

  async sendTestEmail(to: string, message?: string): Promise<void> {
    const { transporter, from } = await this.createTransport();

    this.logSmtpConfiguration('Test email', from, to);

    await transporter.sendMail({
      from,
      to,
      subject: 'PayAssure email test',
      text: message || 'This is a test email from PayAssure.',
    });

    this.logger.log(`Test email sent to ${to}`);
  }
}
