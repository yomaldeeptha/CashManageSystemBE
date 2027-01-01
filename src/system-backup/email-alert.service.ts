import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

export type AlertEventType =
  | 'backup_success'
  | 'backup_failed'
  | 'upload_failed'
  | 'low_disk'
  | 'db_unavailable'
  | 'restore_completed'
  | 'test_alert';

@Injectable()
export class EmailAlertService {
  private readonly logger = new Logger(EmailAlertService.name);
  private readonly lastSentByKey = new Map<string, number>();

  constructor(private readonly configService: ConfigService) {}

  isConfigured(): boolean {
    return Boolean(
      this.configService.get<string>('SMTP_HOST')?.trim() &&
        this.configService.get<string>('SMTP_FROM')?.trim(),
    );
  }

  getDefaultRecipients(): string {
    return (this.configService.get<string>('ALERT_EMAIL_TO') || '').trim();
  }

  private createTransport() {
    const host = this.configService.get<string>('SMTP_HOST')?.trim();
    const port = Number(this.configService.get('SMTP_PORT') || 587);
    const secure = String(this.configService.get('SMTP_SECURE') || 'false').toLowerCase() === 'true';
    const user = this.configService.get<string>('SMTP_USER')?.trim();
    const pass = this.configService.get<string>('SMTP_PASS');

    return nodemailer.createTransport({
      host,
      port,
      secure,
      ...(user ? { auth: { user, pass: pass || '' } } : {}),
    });
  }

  async sendAlert(params: {
    event: AlertEventType;
    subject: string;
    bodyText: string;
    recipientsOverride?: string | null;
    dedupeKey?: string;
    dedupeWindowMs?: number;
  }): Promise<{ sent: boolean; skipped?: string }> {
    if (!this.isConfigured()) {
      this.logger.warn(`SMTP not configured — skipping "${params.event}" alert: ${params.subject}`);
      return { sent: false, skipped: 'smtp_not_configured' };
    }

    const rawTo = (params.recipientsOverride || this.getDefaultRecipients() || '').trim();
    const to = rawTo
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.includes('@'))
      .join(', ');

    if (!to) {
      return { sent: false, skipped: 'no_recipients' };
    }

    if (params.dedupeKey && params.dedupeWindowMs) {
      const last = this.lastSentByKey.get(params.dedupeKey) || 0;
      if (Date.now() - last < params.dedupeWindowMs) {
        return { sent: false, skipped: 'deduplicated' };
      }
      this.lastSentByKey.set(params.dedupeKey, Date.now());
    }

    const from = this.configService.get<string>('SMTP_FROM')!.trim();
    try {
      const transport = this.createTransport();
      await transport.sendMail({
        from,
        to,
        subject: `[BNF Connect CMS] ${params.subject}`,
        text: `${params.bodyText}\n\nTimestamp (UTC): ${new Date().toISOString()}\nNote: This automated message contains no credentials, tokens, or financial data.`,
      });
      return { sent: true };
    } catch (err) {
      this.logger.error(
        `Failed to send SMTP alert "${params.event}": ${err instanceof Error ? err.message : String(err)}`,
      );
      return { sent: false, skipped: 'smtp_send_error' };
    }
  }
}
