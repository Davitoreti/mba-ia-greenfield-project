import { registerAs } from '@nestjs/config';

export default registerAs('videoDelivery', () => ({
  ttlSeconds: Number(process.env.VIDEO_DELIVERY_TTL_SECONDS ?? 900),
}));
