const mailpitUrl = `http://${process.env.MAIL_HOST ?? 'mailpit'}:8025`;

interface MailpitAddress {
  Address: string;
}
interface MailpitMessage {
  ID: string;
  To: MailpitAddress[];
  From: MailpitAddress;
  Subject: string;
}
interface MailpitDetail extends MailpitMessage {
  HTML: string;
}

export async function getMailpitMessages(): Promise<MailpitMessage[]> {
  const res = await fetch(`${mailpitUrl}/api/v1/messages`);
  const data = (await res.json()) as { messages: MailpitMessage[] };
  return data.messages ?? [];
}

export async function getMailpitMessage(id: string): Promise<MailpitDetail> {
  const res = await fetch(`${mailpitUrl}/api/v1/message/${id}`);
  return (await res.json()) as MailpitDetail;
}

export async function clearMailpitMessages(): Promise<void> {
  await fetch(`${mailpitUrl}/api/v1/messages`, { method: 'DELETE' });
}
