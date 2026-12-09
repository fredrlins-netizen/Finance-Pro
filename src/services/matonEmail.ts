/**
 * Maton Gmail API Gateway Client
 * Envia e-mail transacional via Gmail (https://gateway.maton.ai/google-mail/gmail/v1/users/me/messages/send)
 * usando exclusivamente process.env.MATON_API_KEY (nunca exposta ao frontend).
 */

const MATON_GMAIL_SEND_URL =
  'https://gateway.maton.ai/google-mail/gmail/v1/users/me/messages/send';

export function isMatonConfigured(): boolean {
  return Boolean(process.env.MATON_API_KEY?.trim());
}

function encodeMimeHeaderUtf8(text: string): string {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return `=?UTF-8?B?${b64}?=`;
}

function stripHeaderInjection(val: string): string {
  return String(val || '').replace(/[\r\n]+/g, ' ').trim();
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildBase64UrlMimeMessage(params: {
  toEmail: string;
  subject: string;
  textBody: string;
  htmlBody: string;
}): string {
  const boundary = `fp_boundary_${Date.now().toString(16)}`;
  const cleanTo = stripHeaderInjection(params.toEmail);
  const cleanSubject = encodeMimeHeaderUtf8(stripHeaderInjection(params.subject));

  const lines = [
    `To: ${cleanTo}`,
    `Subject: ${cleanSubject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(params.textBody, 'utf8').toString('base64'),
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(params.htmlBody, 'utf8').toString('base64'),
    '',
    `--${boundary}--`,
  ];

  const rawMime = lines.join('\r\n');
  return Buffer.from(rawMime, 'utf8').toString('base64url');
}

export interface MatonEmailResult {
  sent: boolean;
  configured: boolean;
  provider: string;
  messageId?: string | null;
  detail: string;
}

export async function sendPasswordResetEmailViaMaton(params: {
  toEmail: string;
  userName: string;
  tempPassword: string;
  expiresAt: Date;
  loginUrl?: string | null;
}): Promise<MatonEmailResult> {
  const apiKey = process.env.MATON_API_KEY?.trim();
  if (!apiKey) {
    return {
      sent: false,
      configured: false,
      provider: 'maton_unconfigured',
      detail: 'MATON_API_KEY não configurada no ambiente do servidor.',
    };
  }

  const email = stripHeaderInjection(params.toEmail).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return {
      sent: false,
      configured: true,
      provider: 'maton_invalid_recipient',
      detail: 'Endereço de e-mail do destinatário inválido.',
    };
  }

  const expiresBr = params.expiresAt.toLocaleString('pt-BR', {
    timeZone: 'America/Recife',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const safeName = params.userName?.trim() || 'Colaborador';
  const subject = 'FinancePro Assessoria · Senha Temporária de Acesso (válida por 1 hora)';

  const textBody = [
    `Olá, ${safeName}!`,
    '',
    'Recebemos uma solicitação de recuperação de senha em "Esqueci a senha" para o seu acesso corporativo no FinancePro Assessoria.',
    'Sua senha anterior foi substituída imediatamente pela senha temporária abaixo:',
    '',
    `Senha temporária: ${params.tempPassword}`,
    `Validade: 01 hora (até ${expiresBr})`,
    ...(params.loginUrl ? [`Portal de acesso: ${params.loginUrl}`] : []),
    '',
    'IMPORTANTE:',
    '- Por segurança, no seu primeiro próximo acesso utilizando esta senha temporária, o sistema exigirá a criação de uma nova senha pessoal definitiva.',
    '- Caso você não tenha solicitado esta alteração, comunique imediatamente a administração.',
  ].join('\n');

  const htmlBody = `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background:#f8fafc; padding:24px; color:#0f172a;">
    <div style="max-width:560px; margin:0 auto; background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:24px;">
      <h2 style="margin:0 0 12px 0; font-size:18px; color:#0f172a;">Recuperação de Acesso · FinancePro Assessoria</h2>
      <p style="margin:0 0 12px 0; font-size:14px; line-height:1.5;">
        Olá, <strong>${escapeHtml(safeName)}</strong>!
      </p>
      <p style="margin:0 0 16px 0; font-size:14px; line-height:1.5; color:#334155;">
        Conforme solicitado em <strong>Esqueci a senha</strong>, sua senha anterior foi substituída pela senha temporária abaixo:
      </p>
      <div style="background:#0f172a; color:#f8fafc; border-radius:10px; padding:16px; text-align:center; margin:0 0 16px 0;">
        <div style="font-size:11px; text-transform:uppercase; letter-spacing:1px; color:#94a3b8; margin-bottom:6px;">Senha Temporária (01h)</div>
        <div style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:20px; font-weight:700; letter-spacing:1.5px; color:#34d399;">
          ${escapeHtml(params.tempPassword)}
        </div>
        <div style="font-size:12px; color:#cbd5e1; margin-top:8px;">
          Válida por <strong>1 hora</strong> · Expira em ${escapeHtml(expiresBr)}
        </div>
      </div>
      ${
        params.loginUrl
          ? `<p style="margin:0 0 16px 0; text-align:center;">
               <a href="${escapeHtml(params.loginUrl)}" style="display:inline-block; background:#059669; color:#ffffff; text-decoration:none; padding:10px 18px; border-radius:8px; font-size:13px; font-weight:600;">
                 Acessar o Sistema
               </a>
             </p>`
          : ''
      }
      <p style="margin:0; font-size:12px; line-height:1.5; color:#64748b;">
        No seu primeiro acesso com esta senha temporária, o sistema solicitará obrigatoriamente a definição de uma nova senha definitiva. Caso não reconheça esta solicitação, avise o administrador.
      </p>
    </div>
  </div>`;

  const raw = buildBase64UrlMimeMessage({
    toEmail: email,
    subject,
    textBody,
    htmlBody,
  });

  try {
    const resp = await fetch(MATON_GMAIL_SEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(15000),
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) {
      const errMsg = String(
        (data.error as Record<string, unknown> | undefined)?.message ||
          data.message ||
          data.error ||
          `Maton HTTP ${resp.status}`
      );
      return {
        sent: false,
        configured: true,
        provider: 'maton_gateway_error',
        detail: errMsg,
      };
    }
    return {
      sent: true,
      configured: true,
      provider: 'maton_gmail',
      messageId: typeof data.id === 'string' ? data.id : null,
      detail: 'E-mail com senha temporária (1h) enviado via Maton Gmail Gateway.',
    };
  } catch (err) {
    return {
      sent: false,
      configured: true,
      provider: 'maton_network_error',
      detail: err instanceof Error ? err.message : 'Erro de rede ao acionar Maton Gmail Gateway.',
    };
  }
}
