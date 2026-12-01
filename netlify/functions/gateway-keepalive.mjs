import { runGatewayKeepalive } from '../../server/api.mjs';

// Netlify Scheduled Function: pings the configured WhatsApp Gateway /health every 10 min on production deploys
// to reduce cold starts / idle sleep on Render Free (within Render's 15-min idle window).
export const config = {
  schedule: '*/10 * * * *',
};

export default async function handler() {
  const result = await runGatewayKeepalive();
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
