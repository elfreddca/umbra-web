import {timingSafeEqual} from 'node:crypto';
import {clipAvailable,clipClient} from '../../lib/clip.js';
import {googleClient,googleReady} from '../../lib/google.js';
import {reportsFrom,sync} from '../../lib/ledger.js';

export default async function conciliar(req,res){
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='GET'){
    res.setHeader('Allow','GET');
    return res.status(405).end();
  }
  const secret=process.env.CRON_SECRET;
  const expected=Buffer.from('Bearer '+secret);
  const header=Buffer.from(String(req.headers.authorization||''));
  if(!secret || header.length!==expected.length || !timingSafeEqual(header,expected)) return res.status(401).end();
  if(!clipAvailable() || !googleReady()) return res.status(503).end();
  try {
    const google=await googleClient();
    const [items,reports]=await Promise.all([clipClient().history(), google.reports().then(reportsFrom)]);
    await sync(google,items,reports);
    return res.status(200).end();
  } catch {
    console.error('Clip reconciliation incomplete');
    return res.status(502).end();
  }
}
